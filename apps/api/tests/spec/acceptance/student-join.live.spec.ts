import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Response } from "supertest";
import type { Redis } from "ioredis";
import { Client } from "pg";
import { asc, count, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { databaseNow, participants, schema, sessions } from "@engageed/db";
import {
	collectionResponseSchema,
	DISPLAY_NAME_MAX_LENGTH,
	errorResponseSchema,
	participantSchema,
	participantSessionSchema,
	type ParticipantSessionResponse,
	type QuestionEnvelope as Question,
	sessionSchema,
	type Session,
} from "@engageed/shared";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createFakeOidc, setCookies } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import {
	http,
	loadLiveSessionSeams,
	randomJoinCode,
	type Replica,
	startReplica,
	type LiveSessionSeams,
} from "../../support/live-sessions";
import {
	clearedCookie,
	decodeToken,
	loadParticipantSeams,
	mintToken,
	PARTICIPANT_COOKIE_NAME,
	participantSeamProblems,
	participantToken,
	type ParticipantSeams,
	SECURE_PARTICIPANT_COOKIE_NAME,
	setCookieLine,
	TEST_PARTICIPANT_TOKEN,
} from "../../support/participants";
import { createQuestion, mcqInput } from "../../support/questions";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F7 "student join" (API, rules 1-8), written from the
// acceptance criteria, packages/shared/src/participants.ts and ADR-008 before
// any implementation. Two API replicas share a throwaway Postgres database
// and a Valkey key prefix, as two API containers would; the participants
// router is wired from the seams documented in tests/support/participants.ts.
// Skipped when Postgres or Valkey does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("student join acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const NO_LIVE_SESSION = "No live session has that join code.";
const NOT_SIGNED_IN = "Not signed in.";

/** The shared response schema, strict at every level: an ownerId, a collectionId or any other extra field fails. */
const strictParticipantResponse = z
	.object({ participant: participantSchema.strict(), session: participantSessionSchema.strict() })
	.strict();

function expectJsonError(res: Response, status: number, message?: string) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
	if (message !== undefined) {
		expect(res.body.error).toBe(message);
	}
}

/** Status, type and body of a response, for proving two 404s are the same. */
const snapshot = (res: Response) => ({ status: res.status, type: res.type, body: res.text });

function parsed(res: Response, status: number): ParticipantSessionResponse {
	expect(res.status, `body ${res.text}`).toBe(status);
	return strictParticipantResponse.parse(res.body);
}

/** The `name=value` pair to send back, from a response that set the participant cookie. */
function cookieFrom(res: Response, name = PARTICIPANT_COOKIE_NAME): string {
	const token = participantToken(res, name);
	expect(token, `no ${name} cookie in ${String(res.headers["set-cookie"])}`).toBeDefined();
	return `${name}=${token}`;
}

/** The attributes of a Set-Cookie line, lower-cased names. */
function attributes(line: string): Map<string, string> {
	return new Map(
		line
			.split(";")
			.slice(1)
			.map((part) => {
				const [name, ...value] = part.trim().split("=");
				return [name.toLowerCase(), value.join("=")] as [string, string];
			}),
	);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const nowSeconds = () => Math.floor(Date.now() / 1000);

describe.skipIf(!reachable)("student join acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const oidc = createFakeOidc();
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let liveSeams: LiveSessionSeams;
	let seams: ParticipantSeams;
	let one: Replica;
	let two: Replica;

	type ReplicaOptions = { joinMaxPerIp?: number; secure?: boolean; trustProxy?: number; limiterPrefix?: string };

	/** One API replica with the participants router as src/index.ts will mount it. */
	const replica = async (options: ReplicaOptions = {}) => {
		const redis = createRequestRedisConnection(redisUrl, "acceptance-join");
		connections.push(redis);
		const router = seams.createParticipantsRouter({
			participants: seams.createParticipantStore(postgres.db),
			limiter: createRedisRateLimiter(redis),
			limits: { joinMaxPerIp: options.joinMaxPerIp ?? 1000, joinWindowSeconds: 300 },
			participantToken: TEST_PARTICIPANT_TOKEN,
			cookie: { secure: options.secure ?? false },
			keyPrefix: options.limiterPrefix ?? keyPrefix,
		});
		const started = await startReplica({
			postgres,
			redisUrl,
			keyPrefix,
			oidc,
			seams: liveSeams,
			connections,
			routers: [{ path: "/api/participants", router }],
			trustProxy: options.trustProxy,
		});
		replicas.push(started);
		return started;
	};

	beforeAll(async () => {
		liveSeams = await loadLiveSessionSeams();
		seams = await loadParticipantSeams();
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		one = await replica();
		two = await replica();
	});

	afterAll(async () => {
		await Promise.all(replicas.map((r) => r.close()));
		const keys = connections[0] ? await connections[0].keys(`${keyPrefix}*`) : [];
		if (keys.length > 0) {
			await connections[0].del(...keys);
		}
		await Promise.all(connections.map((connection) => connection.quit()));
		await postgres?.close();
		await database?.drop();
	});

	const participantsOf = async (sessionId: string) =>
		postgres.db
			.select({ id: participants.id, display_name: participants.displayName })
			.from(participants)
			.where(eq(participants.sessionId, sessionId))
			.orderBy(asc(participants.joinedAt), asc(participants.id));
	/** Every column of a session row as Postgres's whole-row text, which has no builder and keeps microseconds. */
	const sessionRow = async (id: string) =>
		(await postgres.db.select({ row: sql<string>`${sessions}::text` }).from(sessions).where(eq(sessions.id, id)))[0]?.row;
	const participantCount = async () => postgres.db.select({ n: count() }).from(participants);

	// REST calls, each through whichever replica is given.
	const join = (r: Replica, body: unknown, cookie?: string) => {
		const req = http(r).post("/api/participants");
		if (cookie) {
			req.set("Cookie", cookie);
		}
		return req.send(body as object);
	};
	const me = (r: Replica, cookie?: string) => {
		const req = http(r).get("/api/participants/me");
		return cookie ? req.set("Cookie", cookie) : req;
	};
	const readSession = (r: Replica, sessionId: string, who: SignedInInstructor) =>
		http(r).get(`/api/sessions/${sessionId}`).set("Cookie", who.cookie);
	const setCurrent = (r: Replica, sessionId: string, who: SignedInInstructor, questionId: string | null) =>
		http(r).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });
	const end = (r: Replica, sessionId: string, who: SignedInInstructor) =>
		http(r).post(`/api/sessions/${sessionId}/end`).set("Cookie", who.cookie).send({});

	const instructor = (name: string) => signIn(one.app, oidc, name);

	/** A live session of a new collection of `who`'s with one MCQ. */
	async function started(who: SignedInInstructor, title = "Week 7") {
		const res = await http(one).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201);
		const collection = collectionResponseSchema.parse(res.body).collection;
		const questions: Question[] = [await createQuestion(one.app, who, collection.id, mcqInput("Which is a vector?"))];
		const startRes = await http(one).post(`/api/collections/${collection.id}/sessions`).set("Cookie", who.cookie).send({});
		expect(startRes.status, startRes.text).toBe(201);
		const session: Session = sessionSchema.parse(startRes.body.session);
		return { collection, questions, session };
	}

	/** Joins `session` as `name` from a browser with no participant cookie. */
	async function joined(session: Session, name = "Sam", r: Replica = one) {
		const res = await join(r, { joinCode: session.joinCode, displayName: name });
		const body = parsed(res, 201);
		return { res, body, participant: body.participant, cookie: cookieFrom(res) };
	}

	/** A code that no session holds. */
	async function unusedCode(): Promise<string> {
		for (;;) {
			const code = randomJoinCode();
			if ((await postgres.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.joinCode, code))).length === 0) {
				return code;
			}
		}
	}

	it("loads the F7 seams (createParticipantStore, createParticipantsRouter)", () => {
		expect(participantSeamProblems()).toEqual([]);
	});

	describe("rule 1: joining a live session", () => {
		it("answers 201 { participant, session } with the session's state, code and title, and stores the participant", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada, "Thermodynamics");

			const res = await join(two, { joinCode: session.joinCode, displayName: "Sam" });

			const body = parsed(res, 201);
			const now = (await readSession(one, session.id, ada)).body.session as Session;
			expect(body).toEqual({
				participant: { id: body.participant.id, displayName: "Sam" },
				session: {
					sessionId: session.id,
					status: "live",
					currentQuestionId: null,
					questionPhase: null,
					answerRevealed: false,
					resultsShown: false,
					updatedAt: now.updatedAt,
					qa: { open: false, slot: false, perMinute: 5 },
					joinCode: session.joinCode,
					collectionTitle: "Thermodynamics",
				},
			});
			expect(await participantsOf(session.id)).toEqual([{ id: body.participant.id, display_name: "Sam" }]);
		});

		it("sets an httpOnly, SameSite=Lax, Path=/ participant cookie holding a v1 token for that participant and session", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const before = nowSeconds();

			const { res, participant } = await joined(session);

			const line = setCookieLine(res, PARTICIPANT_COOKIE_NAME) ?? "";
			const attrs = attributes(line);
			expect(attrs.has("httponly"), line).toBe(true);
			expect(attrs.get("samesite")?.toLowerCase(), line).toBe("lax");
			expect(attrs.get("path"), line).toBe("/");
			expect(attrs.has("secure"), line).toBe(false);
			expect(attrs.has("domain"), line).toBe(false);
			expect(setCookieLine(res, SECURE_PARTICIPANT_COOKIE_NAME)).toBeUndefined();

			// ADR-008: v1.<payload>.<HMAC-SHA256 over "v1.<payload>">, expiring after the TTL.
			const token = participantToken(res) ?? "";
			const [version, body, signature] = token.split(".");
			expect(version).toBe("v1");
			expect(signature).toBe(createHmac("sha256", TEST_PARTICIPANT_TOKEN.secret).update(`v1.${body}`).digest("base64url"));
			const payload = decodeToken(token);
			expect(payload.p).toBe(participant.id);
			expect(payload.s).toBe(session.id);
			expect(payload.e).toBeGreaterThanOrEqual(before + TEST_PARTICIPANT_TOKEN.ttlSeconds - 5);
			expect(payload.e).toBeLessThanOrEqual(nowSeconds() + TEST_PARTICIPANT_TOKEN.ttlSeconds + 5);
			// The cookie lives as long as the token.
			const maxAge = Number(attrs.get("max-age"));
			expect(maxAge, line).toBeGreaterThanOrEqual(TEST_PARTICIPANT_TOKEN.ttlSeconds - 5);
			expect(maxAge, line).toBeLessThanOrEqual(TEST_PARTICIPANT_TOKEN.ttlSeconds + 5);
		});

		it("names the cookie __Host-engageed_participant and marks it Secure with COOKIE_SECURE", async () => {
			const secure = await replica({ secure: true });
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			const res = await join(secure, { joinCode: session.joinCode, displayName: "Sam" });

			const body = parsed(res, 201);
			expect(setCookieLine(res, PARTICIPANT_COOKIE_NAME)).toBeUndefined();
			const line = setCookieLine(res, SECURE_PARTICIPANT_COOKIE_NAME) ?? "";
			const attrs = attributes(line);
			expect(attrs.has("secure"), line).toBe(true);
			expect(attrs.has("httponly"), line).toBe(true);
			expect(attrs.get("samesite")?.toLowerCase(), line).toBe("lax");
			expect(attrs.get("path"), line).toBe("/");
			expect(attrs.has("domain"), line).toBe(false);

			const cookie = cookieFrom(res, SECURE_PARTICIPANT_COOKIE_NAME);
			expect(parsed(await me(secure, cookie), 200).participant).toEqual(body.participant);
			// The plain name is not read when the cookie must be Secure.
			const token = participantToken(res, SECURE_PARTICIPANT_COOKIE_NAME);
			expectJsonError(await me(secure, `${PARTICIPANT_COOKIE_NAME}=${token}`), 401);
		});

		it("accepts the code in any letter case and with surrounding spaces, and trims the name", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			const res = await join(one, { joinCode: `  ${session.joinCode.toLowerCase()}\t`, displayName: "  Sam Smith  " });

			const body = parsed(res, 201);
			expect(body.session.sessionId).toBe(session.id);
			expect(body.session.joinCode).toBe(session.joinCode);
			expect(body.participant.displayName).toBe("Sam Smith");
			expect(await participantsOf(session.id)).toEqual([{ id: body.participant.id, display_name: "Sam Smith" }]);
		});

		it("accepts a name of exactly the longest length", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const name = "N".repeat(DISPLAY_NAME_MAX_LENGTH);

			const { participant } = await joined(session, name);

			expect(participant.displayName).toBe(name);
		});

		it("shows the question open at the time of joining", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const opened = await setCurrent(one, session.id, ada, questions[0].id);
			expect(opened.status, opened.text).toBe(200);

			const { body } = await joined(session);

			expect(body.session.currentQuestionId).toBe(questions[0].id);
			expect(body.session.updatedAt).toBe(opened.body.session.updatedAt);
		});

		it("makes a separate participant for each browser, even with the same name", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			const first = await joined(session, "Sam", one);
			const second = await joined(session, "Sam", two);

			expect(second.participant.id).not.toBe(first.participant.id);
			expect(second.cookie).not.toBe(first.cookie);
			expect(await participantsOf(session.id)).toHaveLength(2);
		});
	});

	describe("rule 2: a code with no live session", () => {
		it("answers 404 with the contract's message for an unknown code, sets no cookie and stores nothing", async () => {
			const before = await participantCount();

			const res = await join(one, { joinCode: await unusedCode(), displayName: "Sam" });

			expectJsonError(res, 404, NO_LIVE_SESSION);
			expect(setCookies(res).filter((line) => line.includes("participant"))).toEqual([]);
			expect(await participantCount()).toEqual(before);
		});

		it("answers the same 404 for an ended session's code, in any case, and adds no participant to it", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			await joined(session, "Early");
			expect((await end(one, session.id, ada)).status).toBe(200);
			const reference = await join(one, { joinCode: await unusedCode(), displayName: "Sam" });

			for (const code of [session.joinCode, ` ${session.joinCode.toLowerCase()} `]) {
				const res = await join(two, { joinCode: code, displayName: "Sam" });
				expectJsonError(res, 404, NO_LIVE_SESSION);
				expect(snapshot(res)).toEqual(snapshot(reference));
				expect(setCookies(res).filter((line) => line.includes("participant"))).toEqual([]);
			}
			expect((await participantsOf(session.id)).map((row) => row.display_name)).toEqual(["Early"]);
		});

		it("leaves a browser's existing participant cookie alone", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const { cookie, participant } = await joined(session);

			const res = await join(one, { joinCode: await unusedCode(), displayName: "Sam" }, cookie);

			expectJsonError(res, 404, NO_LIVE_SESSION);
			expect(setCookies(res).filter((line) => line.includes("participant"))).toEqual([]);
			expect(parsed(await me(one, cookie), 200).participant).toEqual(participant);
		});

		it("answers 400 to an invalid body without touching a live session", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			for (const body of [
				{ joinCode: session.joinCode },
				{ joinCode: session.joinCode, displayName: "" },
				{ joinCode: session.joinCode, displayName: "Sam", sessionId: session.id },
			]) {
				expectJsonError(await join(one, body), 400);
			}
			expect(await participantsOf(session.id)).toEqual([]);
		});
	});

	describe("rule 3: joining again", () => {
		it("from a browser whose token is for the same session answers 200 with the same participant, renamed", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const { cookie, participant } = await joined(session, "Sam");

			const res = await join(two, { joinCode: session.joinCode.toLowerCase(), displayName: "Samantha" }, cookie);

			const body = parsed(res, 200);
			expect(body.participant).toEqual({ id: participant.id, displayName: "Samantha" });
			expect(body.session.sessionId).toBe(session.id);
			expect(await participantsOf(session.id)).toEqual([{ id: participant.id, display_name: "Samantha" }]);
			// Whatever cookie the browser holds now still names the same participant.
			const now = participantToken(res) ? cookieFrom(res) : cookie;
			expect(parsed(await me(one, now), 200).participant).toEqual({ id: participant.id, displayName: "Samantha" });
		});

		it("twice at once with the same token answers 200 to both and keeps one participant", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const { cookie, participant } = await joined(session, "Sam");

			const results = await Promise.all([
				join(one, { joinCode: session.joinCode, displayName: "Sam A" }, cookie),
				join(two, { joinCode: session.joinCode, displayName: "Sam B" }, cookie),
			]);

			for (const res of results) {
				expect(parsed(res, 200).participant.id).toBe(participant.id);
			}
			const rows = await participantsOf(session.id);
			expect(rows).toHaveLength(1);
			expect(["Sam A", "Sam B"]).toContain(rows[0].display_name);
		});

		it("with a token for another session answers 201 with a new participant and replaces the cookie", async () => {
			const ada = await instructor("Ada");
			const { session: first } = await started(ada, "Monday");
			const { session: second } = await started(ada, "Tuesday");
			const old = await joined(first, "Sam");

			const res = await join(one, { joinCode: second.joinCode, displayName: "Sam" }, old.cookie);

			const body = parsed(res, 201);
			expect(body.participant.id).not.toBe(old.participant.id);
			expect(body.session.sessionId).toBe(second.id);
			const cookie = cookieFrom(res);
			expect(decodeToken(cookie.split("=")[1])).toMatchObject({ p: body.participant.id, s: second.id });
			expect(parsed(await me(two, cookie), 200).session.sessionId).toBe(second.id);
			// The old participant stays in the old session, unchanged.
			expect(await participantsOf(first.id)).toEqual([{ id: old.participant.id, display_name: "Sam" }]);
			expect(await participantsOf(second.id)).toEqual([{ id: body.participant.id, display_name: "Sam" }]);
		});

		it("with a token for an ended session answers 201 in the live one", async () => {
			const ada = await instructor("Ada");
			const { session: first } = await started(ada, "Monday");
			const old = await joined(first, "Sam");
			expect((await end(one, first.id, ada)).status).toBe(200);
			const { session: second } = await started(ada, "Tuesday");

			const body = parsed(await join(one, { joinCode: second.joinCode, displayName: "Sam" }, old.cookie), 201);

			expect(body.participant.id).not.toBe(old.participant.id);
			expect(body.session.sessionId).toBe(second.id);
		});

		it("with an invalid token for the same session (tampered, expired, wrongly signed, deleted participant) answers 201 with a new participant", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const victim = await joined(session, "Victim");
			const deleted = await joined(session, "Deleted");
			await postgres.db.delete(participants).where(eq(participants.id, deleted.participant.id));
			const valid = { p: victim.participant.id, s: session.id, e: nowSeconds() + 3600 };
			const tampered = (() => {
				const [, , signature] = (victim.cookie.split("=")[1] ?? "").split(".");
				const forged = mintToken({ ...valid, p: randomUUID() }, TEST_PARTICIPANT_TOKEN.secret).split(".")[1];
				return `v1.${forged}.${signature}`;
			})();
			const tokens = [
				tampered,
				mintToken({ ...valid, e: nowSeconds() - 1 }, TEST_PARTICIPANT_TOKEN.secret),
				mintToken(valid, "a-different-secret-that-is-long-enough-0000"),
				deleted.cookie.split("=")[1],
				"garbage",
			];

			for (const token of tokens) {
				const res = await join(one, { joinCode: session.joinCode, displayName: "Mallory" }, `${PARTICIPANT_COOKIE_NAME}=${token}`);
				const body = parsed(res, 201);
				expect(body.participant.id, token).not.toBe(victim.participant.id);
				expect(body.participant.id, token).not.toBe(deleted.participant.id);
				expect(participantToken(res), token).toBeDefined();
			}
			// The participant a forged token named was never renamed.
			expect((await participantsOf(session.id)).find((row) => row.id === victim.participant.id)).toEqual({
				id: victim.participant.id,
				display_name: "Victim",
			});
		});
	});

	describe("rule 4: joins are rate limited per client address", () => {
		it("answers 429 { error } with Retry-After past JOIN_MAX_PER_IP, adds nobody, and still lets another address in", async () => {
			const limited = await replica({
				joinMaxPerIp: 3,
				trustProxy: 1,
				limiterPrefix: `${keyPrefix}limited:${randomBytes(3).toString("hex")}:`,
			});
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const from = (ip: string, name: string) =>
				join(limited, { joinCode: session.joinCode, displayName: name }).set("X-Forwarded-For", ip);

			for (let i = 0; i < 3; i++) {
				parsed(await from("198.51.100.20", `Student ${i}`), 201);
			}
			const refused = await from("198.51.100.20", "One too many");

			expectJsonError(refused, 429);
			const retryAfter = Number(refused.headers["retry-after"]);
			expect(Number.isInteger(retryAfter), String(refused.headers["retry-after"])).toBe(true);
			expect(retryAfter).toBeGreaterThanOrEqual(1);
			expect(retryAfter).toBeLessThanOrEqual(300);
			expect(setCookies(refused).filter((line) => line.includes("participant"))).toEqual([]);
			expect((await participantsOf(session.id)).map((row) => row.display_name)).not.toContain("One too many");

			parsed(await from("198.51.100.21", "Next door"), 201);
		});
	});

	describe("rule 5: a join racing the session's end", () => {
		/** Ends the session in a transaction left open, as a concurrent end would be mid-flight. */
		async function endingTransaction(sessionId: string) {
			const client = new Client({ connectionString: database.url });
			await client.connect();
			const db = drizzle(client, { schema });
			// Held open across the join below, so it cannot be a db.transaction callback.
			await db.execute(sql`begin`);
			await db
				.update(sessions)
				.set({ status: "ended", endedAt: databaseNow(), currentQuestionId: null, updatedAt: databaseNow() })
				.where(eq(sessions.id, sessionId));
			return {
				async finish(how: "commit" | "rollback") {
					await db.execute(how === "commit" ? sql`commit` : sql`rollback`);
					await client.end();
				},
			};
		}

		it("never creates a participant when the end commits while the join is in flight", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const ending = await endingTransaction(session.id);

			const pending = join(one, { joinCode: session.joinCode, displayName: "Late" }).then((res) => res);
			await sleep(400);
			await ending.finish("commit");
			const res = await pending;

			expectJsonError(res, 404, NO_LIVE_SESSION);
			expect(setCookies(res).filter((line) => line.includes("participant"))).toEqual([]);
			expect(await participantsOf(session.id)).toEqual([]);
		});

		it("joins as usual when that end rolls back instead", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const ending = await endingTransaction(session.id);

			const pending = join(one, { joinCode: session.joinCode, displayName: "Lucky" }).then((res) => res);
			await sleep(400);
			await ending.finish("rollback");
			const body = parsed(await pending, 201);

			expect(await participantsOf(session.id)).toEqual([{ id: body.participant.id, display_name: "Lucky" }]);
		});

		it("answers each of many joins racing an end across both replicas with 201 and a participant, or 404 and none", async () => {
			const ada = await instructor("Ada");
			for (let round = 0; round < 4; round++) {
				const { session } = await started(ada, `Race ${round}`);
				const joins = Array.from({ length: 12 }, (_, i) =>
					join(i % 2 === 0 ? one : two, { joinCode: session.joinCode, displayName: `Racer ${i}` }).then((res) => res),
				);
				const ended = end(round % 2 === 0 ? two : one, session.id, ada).then((res) => res);
				const results = await Promise.all(joins);
				expect((await ended).status).toBe(200);

				for (const res of results) {
					expect([201, 404], res.text).toContain(res.status);
				}
				const created = results.filter((res) => res.status === 201).map((res) => parsed(res, 201).participant.id);
				expect((await participantsOf(session.id)).map((row) => row.id).sort()).toEqual([...created].sort());
				expectJsonError(await join(one, { joinCode: session.joinCode, displayName: "After" }), 404, NO_LIVE_SESSION);
			}
		});
	});

	describe("rule 6: GET /api/participants/me", () => {
		it("answers 200 with the participant and the session, as joining did, from either replica", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada, "Optics");
			const { body, cookie } = await joined(session, "Sam", one);

			expect(parsed(await me(two, cookie), 200)).toEqual(body);
		});

		it("follows the session as the instructor opens and closes questions", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const { cookie } = await joined(session);

			const opened = await setCurrent(two, session.id, ada, questions[0].id);
			const afterOpen = parsed(await me(one, cookie), 200).session;
			expect(afterOpen).toMatchObject({ currentQuestionId: questions[0].id, updatedAt: opened.body.session.updatedAt });

			const closed = await setCurrent(two, session.id, ada, null);
			const afterClose = parsed(await me(one, cookie), 200).session;
			expect(afterClose).toMatchObject({ currentQuestionId: null, updatedAt: closed.body.session.updatedAt });
		});

		it("still answers once the session has ended, with status ended", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const { cookie, participant } = await joined(session);
			await setCurrent(one, session.id, ada, questions[0].id);
			const ended = await end(one, session.id, ada);
			expect(ended.status).toBe(200);

			const body = parsed(await me(two, cookie), 200);

			expect(body.participant).toEqual(participant);
			expect(body.session).toEqual({
				sessionId: session.id,
				status: "ended",
				currentQuestionId: null,
				questionPhase: null,
				answerRevealed: false,
				resultsShown: false,
				updatedAt: ended.body.session.updatedAt,
				qa: { open: false, slot: false, perMinute: 5 },
				joinCode: session.joinCode,
				collectionTitle: "Week 7",
			});
		});

		it("does not count against the join limit", async () => {
			const limited = await replica({ joinMaxPerIp: 1, limiterPrefix: `${keyPrefix}me:${randomBytes(3).toString("hex")}:` });
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const res = await join(limited, { joinCode: session.joinCode, displayName: "Sam" });
			const cookie = cookieFrom(res);

			for (let i = 0; i < 5; i++) {
				parsed(await me(limited, cookie), 200);
			}
		});
	});

	describe("rule 7: a token that no longer names a participant", () => {
		it("answers 401 { error } and clears the cookie once the participant has been deleted", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const { cookie, participant } = await joined(session);
			await postgres.db.delete(participants).where(eq(participants.id, participant.id));

			const res = await me(one, cookie);

			expectJsonError(res, 401);
			expect(clearedCookie(res, PARTICIPANT_COOKIE_NAME), String(res.headers["set-cookie"])).toBe(true);
		});

		it("answers 401 { error } and clears the cookie once the session has been deleted", async () => {
			const ada = await instructor("Ada");
			const { session, collection } = await started(ada);
			const { cookie } = await joined(session);
			expect((await end(one, session.id, ada)).status).toBe(200);
			// Deleting the collection deletes its ended sessions, and their participants with them.
			await http(one).delete(`/api/collections/${collection.id}`).set("Cookie", ada.cookie).send({}).expect(204);

			const res = await me(two, cookie);

			expectJsonError(res, 401);
			expect(clearedCookie(res, PARTICIPANT_COOKIE_NAME), String(res.headers["set-cookie"])).toBe(true);
		});

		it("answers 401 to a signed token pairing a real participant with another real session", async () => {
			const ada = await instructor("Ada");
			const { session: first } = await started(ada, "Monday");
			const { session: second } = await started(ada, "Tuesday");
			const { participant } = await joined(first);
			const token = mintToken({ p: participant.id, s: second.id, e: nowSeconds() + 3600 }, TEST_PARTICIPANT_TOKEN.secret);

			const res = await me(one, `${PARTICIPANT_COOKIE_NAME}=${token}`);

			expectJsonError(res, 401);
			expect(clearedCookie(res, PARTICIPANT_COOKIE_NAME)).toBe(true);
		});

		it("answers 401 to a real participant's token that is expired, wrongly signed or tampered", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			const samToken = sam.cookie.split("=")[1];
			const kimPayload = kim.cookie.split("=")[1].split(".")[1];
			const real = { p: sam.participant.id, s: session.id };

			for (const token of [
				mintToken({ ...real, e: nowSeconds() - 1 }, TEST_PARTICIPANT_TOKEN.secret),
				mintToken({ ...real, e: nowSeconds() + 3600 }, "a-different-secret-that-is-long-enough-0000"),
				`v1.${kimPayload}.${samToken.split(".")[2]}`,
			]) {
				const res = await me(one, `${PARTICIPANT_COOKIE_NAME}=${token}`);
				expectJsonError(res, 401);
				expect(clearedCookie(res, PARTICIPANT_COOKIE_NAME), token).toBe(true);
			}
			// The genuine token still works.
			expect(parsed(await me(one, sam.cookie), 200).participant).toEqual(sam.participant);
		});
	});

	describe("rule 8: a participant token signs nobody in to an instructor route", () => {
		it("answers 401 'Not signed in.' on instructor routes, under either cookie name, and changes nothing", async () => {
			const ada = await instructor("Ada");
			const { session, collection, questions } = await started(ada);
			const { cookie } = await joined(session);
			const token = cookie.split("=")[1];
			const rowBefore = await sessionRow(session.id);

			for (const sent of [cookie, `engageed_session=${token}`]) {
				const attempts = [
					http(one).get("/api/auth/me").set("Cookie", sent),
					http(one).get("/api/collections").set("Cookie", sent),
					http(one).get(`/api/collections/${collection.id}`).set("Cookie", sent),
					readSession(one, session.id, { id: "", cookie: sent }),
					setCurrent(one, session.id, { id: "", cookie: sent }, questions[0].id),
					end(one, session.id, { id: "", cookie: sent }),
					http(one).post(`/api/collections/${collection.id}/sessions`).set("Cookie", sent).send({}),
				];
				for (const res of await Promise.all(attempts)) {
					expectJsonError(res, 401, NOT_SIGNED_IN);
				}
			}
			expect(await sessionRow(session.id)).toBe(rowBefore);
		});

		it("does not make a signed-in instructor a participant", async () => {
			const ada = await instructor("Ada");

			expectJsonError(await me(one, ada.cookie), 401);
		});
	});
});
