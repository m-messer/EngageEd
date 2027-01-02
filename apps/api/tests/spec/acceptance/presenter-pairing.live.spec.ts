import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { Express } from "express";
import type { Redis } from "ioredis";
import request, { type Response } from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER, sessions } from "@engageed/db";
import { createQuestionRegistry } from "@engageed/plugin-sdk";
import { mcqServerPlugin } from "@engageed/plugins";
import {
	collectionResponseSchema,
	errorResponseSchema,
	formatPresenterCode,
	INVALID_PRESENTER_CODE,
	PRESENTER_CODE_ALPHABET,
	PRESENTER_CODE_MALFORMED,
	PRESENTER_CODE_REQUIRED,
	PRESENTER_SOCKET_ERRORS,
	presenterCodeResponseSchema,
	presenterScreenResponseSchema,
	type Session,
	sessionResponseSchema,
} from "@engageed/shared";
import { SESSION_ENDED, SESSION_NOT_FOUND } from "../../../src/routes/sessions";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createMemoryRateLimiter, setCookies } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { PARTICIPANT_COOKIE_NAME, participantToken, setCookieLine, TEST_PARTICIPANT_TOKEN } from "../../support/participants";
import { createPluginApp } from "../../support/plugins";
import { loadPresenterScreenSeam } from "../../support/presenter-screen";
import {
	loadPresenterSeams,
	PRESENTER_COOKIE_NAME,
	presenterSeamProblems,
	SECURE_PRESENTER_COOKIE_NAME,
	sessionPresentersTable,
} from "../../support/presenters";
import { createQuestion, mcqInput } from "../../support/questions";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F19 "presenter view", slice presenter-pairing
// (criteria 6 and 8 as far as pairing goes), written from ADR-017 and
// packages/shared/src/presenters.ts before any implementation. The owner asks
// for a single-use code; a device that is not signed in pairs with it and gets
// a presenter cookie, which reads that session's screen and nothing else.
// Skipped when Postgres or Valkey does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("presenter pairing acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const NOT_SIGNED_IN = "Not signed in.";
const NOT_PAIRED = PRESENTER_SOCKET_ERRORS.notPaired;

describe("the session_presenters table", () => {
	it("is declared in @engageed/db and shipped as migration 0017", () => {
		expect(sessionPresentersTable(), "schema.sessionPresenters").toBeDefined();
		const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8")) as { entries: { idx: number; tag: string }[] };
		const entry = journal.entries.find((candidate) => candidate.idx === 17);
		expect(entry?.tag.startsWith("0017_"), JSON.stringify(entry)).toBe(true);
		expect(readFileSync(join(MIGRATIONS_FOLDER, `${entry?.tag}.sql`), "utf8")).toContain('"session_presenters"');
	});
});

function expectJsonError(res: Response, status: number, message?: string) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
	if (message !== undefined) {
		expect(res.body.error).toBe(message);
	}
}

/** Status, type and body of a response, for proving two refusals are the same. */
const snapshot = (res: Response) => ({ status: res.status, type: res.type, body: res.text });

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

const sha256 = (text: string) => createHash("sha256").update(text).digest();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A well-formed code no one was given. */
const unissuedCode = () =>
	[...randomBytes(8)].map((byte) => PRESENTER_CODE_ALPHABET[byte % PRESENTER_CODE_ALPHABET.length]).join("");

type Harness = { app: Express; ada: SignedInInstructor };

describe.skipIf(!reachable)("presenter pairing acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance:${randomBytes(4).toString("hex")}:`;
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let redis: Redis;
	let main: Harness;
	let bob: SignedInInstructor;
	let secure: Harness;
	let expiring: Harness;
	let limited: Harness;

	/** The app as src/index.ts will build it, with the presenter store over Valkey and the presenters router mounted. */
	async function harness(options: { secure?: boolean; joinMaxPerIp?: number; codeTtlSeconds?: number } = {}) {
		const seams = await loadPresenterSeams();
		const createScreens = await loadPresenterScreenSeam();
		const ttl = options.codeTtlSeconds === undefined ? {} : { codeTtlSeconds: options.codeTtlSeconds };
		const presenters = seams.createPresenterStore(postgres.db, { redis, keyPrefix, ...ttl });
		const screensOver = (shared: Parameters<NonNullable<Parameters<typeof createPluginApp>[0]["routers"]>>[0]) =>
			createScreens?.(shared.db, { registry: shared.registry, resultsQueue: shared.resultsQueue, log: shared.log }) ?? {};
		const built = createPluginApp({
			postgres,
			registry: createQuestionRegistry([mcqServerPlugin]),
			trustProxy: 1,
			sessionsRouter: (shared) => ({ screens: screensOver(shared), presenters }),
			routers: (shared) => [
				{
					path: "/api/presenters",
					router: seams.createPresentersRouter({
						presenters,
						screens: screensOver(shared),
						limiter: createMemoryRateLimiter(),
						limits: { joinMaxPerIp: options.joinMaxPerIp ?? 1000, joinWindowSeconds: 300 },
						participantToken: TEST_PARTICIPANT_TOKEN,
						cookie: { secure: options.secure ?? false },
						keyPrefix,
					}),
				},
			],
		});
		return { built, harness: { app: built.app, ada: await signIn(built.app, built.oidc, "Ada") } };
	}

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = createRequestRedisConnection(redisUrl, "acceptance-presenters");
		const made = await harness();
		main = made.harness;
		bob = await signIn(made.built.app, made.built.oidc, "Bob");
		secure = (await harness({ secure: true })).harness;
		expiring = (await harness({ codeTtlSeconds: 1 })).harness;
		limited = (await harness({ joinMaxPerIp: 3 })).harness;
	});

	afterAll(async () => {
		const keys = redis ? await redis.keys(`${keyPrefix}*`) : [];
		if (keys.length > 0) {
			await redis.del(...keys);
		}
		await redis?.quit();
		await postgres?.close();
		await database?.drop();
	});

	const post = (on: Harness, path: string, body: unknown, cookie?: string) => {
		const req = request(on.app).post(path).set("Content-Type", "application/json");
		if (cookie !== undefined) {
			req.set("Cookie", cookie);
		}
		return req.send(body as object);
	};
	const get = (on: Harness, path: string, cookie?: string) => {
		const req = request(on.app).get(path);
		return cookie === undefined ? req : req.set("Cookie", cookie);
	};
	const codesPath = (sessionId: string) => `/api/sessions/${sessionId}/presenter-codes`;
	const askForCode = (sessionId: string, who: SignedInInstructor = main.ada, on: Harness = main) => post(on, codesPath(sessionId), {}, who.cookie);
	const pair = (code: unknown, on: Harness = main) => post(on, "/api/presenters", { code });
	const presenterScreen = (cookie: string | undefined, on: Harness = main) => get(on, "/api/presenters/me/screen", cookie);
	const ownersScreen = (sessionId: string) => get(main, `/api/sessions/${sessionId}/screen`, main.ada.cookie);

	/** A live session of a new collection of the harness's Ada, with one MCQ; on screen unless `openFirst` is false. */
	async function liveSession(on: Harness = main, openFirst = false): Promise<Session> {
		const collection = await post(on, "/api/collections", { title: "Week 12" }, on.ada.cookie);
		const collectionId = collectionResponseSchema.parse(collection.body).collection.id;
		const question = await createQuestion(on.app, on.ada, collectionId, mcqInput("Which is a vector?"));
		const started = await post(on, `/api/collections/${collectionId}/sessions`, {}, on.ada.cookie);
		expect(started.status, started.text).toBe(201);
		let session = sessionResponseSchema.parse(started.body).session;
		if (openFirst) {
			const opened = await request(on.app).put(`/api/sessions/${session.id}/current-question`).set("Cookie", on.ada.cookie).send({ questionId: question.id });
			expect(opened.status, opened.text).toBe(200);
			session = sessionResponseSchema.parse(opened.body).session;
		}
		return session;
	}

	const endSession = async (sessionId: string, on: Harness = main) =>
		expect((await post(on, `/api/sessions/${sessionId}/end`, {}, on.ada.cookie)).status).toBe(200);

	async function newCode(sessionId: string, on: Harness = main): Promise<string> {
		const res = await askForCode(sessionId, on.ada, on);
		expect(res.status, res.text).toBe(201);
		return presenterCodeResponseSchema.parse(res.body).code;
	}

	/** The `name=value` presenter cookie a 204 pairing set. */
	function cookieFrom(res: Response, name = PRESENTER_COOKIE_NAME): string {
		expect(res.status, res.text).toBe(204);
		const value = participantToken(res, name);
		expect(value, `no ${name} cookie in ${String(res.headers["set-cookie"])}`).toBeDefined();
		return `${name}=${value}`;
	}

	const paired = async (sessionId: string, on: Harness = main) => cookieFrom(await pair(await newCode(sessionId, on), on));

	async function rowsOf(sessionId: string) {
		const table = sessionPresentersTable();
		expect(table, "@engageed/db exports schema.sessionPresenters").toBeDefined();
		if (table === undefined) {
			return [];
		}
		return postgres.db.select().from(table).where(eq(table.sessionId, sessionId));
	}

	it("loads the presenter store and router", () => {
		expect(presenterSeamProblems()).toEqual([]);
	});

	describe("POST /api/sessions/:sessionId/presenter-codes", () => {
		it("gives the owner of a live session 201 with an 8-character code from the alphabet, expiring in about 300 seconds, not to be stored", async () => {
			const session = await liveSession();

			const res = await askForCode(session.id);

			expect(res.status, res.text).toBe(201);
			expect(res.headers["cache-control"]).toBe("no-store");
			const { code, expiresAt } = presenterCodeResponseSchema.strict().parse(res.body);
			expect(code).toHaveLength(8);
			expect(code.split("").every((character) => PRESENTER_CODE_ALPHABET.includes(character)), code).toBe(true);
			const left = Date.parse(expiresAt) / 1000 - nowSeconds();
			expect(left).toBeGreaterThan(290);
			expect(left).toBeLessThanOrEqual(301);
			expect(await newCode(session.id)).not.toBe(code);
		});

		it("keeps only the code's SHA-256 in Valkey, never the code, and lets every key expire within the code's life", async () => {
			const code = await newCode((await liveSession()).id);
			const keys = await redis.keys(`${keyPrefix}*`);
			const digest = sha256(code);

			expect(keys.some((key) => key.includes(digest.toString("hex")) || key.includes(digest.toString("base64url"))), keys.join("\n")).toBe(true);
			for (const key of keys) {
				const stored = (await redis.dumpBuffer(key)) ?? Buffer.alloc(0);
				for (const spelling of [code, formatPresenterCode(code), code.toLowerCase()]) {
					expect(key.includes(spelling), key).toBe(false);
					expect(stored.includes(spelling), `the value of ${key}`).toBe(false);
				}
				const ttl = await redis.pttl(key);
				expect(ttl, key).toBeGreaterThan(0);
				expect(ttl, key).toBeLessThanOrEqual(300_000);
			}
		});

		it("answers another instructor's session, an unknown one and a non-UUID with the same 404, and leaves the owner's codes working", async () => {
			const session = await liveSession();
			const codes = [await newCode(session.id), await newCode(session.id), await newCode(session.id)];
			const keysBefore = (await redis.keys(`${keyPrefix}*`)).sort();

			const bobs = await askForCode(session.id, bob);
			const again = await askForCode(session.id, bob);
			const unknown = await askForCode(randomUUID());
			const notUuid = await askForCode("not-a-uuid");

			expectJsonError(bobs, 404, SESSION_NOT_FOUND);
			for (const other of [again, unknown, notUuid]) {
				expect(snapshot(other)).toEqual(snapshot(bobs));
			}
			expect((await redis.keys(`${keyPrefix}*`)).sort()).toEqual(keysBefore);
			for (const code of codes) {
				cookieFrom(await pair(code));
			}
		});

		it("answers 409 SESSION_ENDED for an ended session", async () => {
			const session = await liveSession();
			await endSession(session.id);

			expectJsonError(await askForCode(session.id), 409, SESSION_ENDED);
		});

		it("refuses a body that is not {}", async () => {
			const session = await liveSession();

			expectJsonError(await post(main, codesPath(session.id), { code: "ABCDEFGH" }, main.ada.cookie), 400);
		});

		it("needs a signed-in instructor and a JSON body: signed out, a participant's cookie alone, or text is refused", async () => {
			const session = await liveSession();
			const joined = await post(main, "/api/participants", { joinCode: session.joinCode, displayName: "Sam" });
			expect(joined.status, joined.text).toBe(201);
			const participantCookie = `${PARTICIPANT_COOKIE_NAME}=${participantToken(joined)}`;

			expectJsonError(await post(main, codesPath(session.id), {}), 401, NOT_SIGNED_IN);
			expectJsonError(await post(main, codesPath(session.id), {}, participantCookie), 401, NOT_SIGNED_IN);
			const text = await request(main.app).post(codesPath(session.id)).set("Cookie", main.ada.cookie).set("Content-Type", "text/plain").send("{}");
			expectJsonError(text, 415);
		});

		it("keeps at most 3 unused codes a session: a 4th drops the oldest, and another session's codes are untouched", async () => {
			const session = await liveSession();
			const neighbour = await liveSession();
			const neighbours = await newCode(neighbour.id);
			const codes = [];
			for (let index = 0; index < 4; index++) {
				codes.push(await newCode(session.id));
			}

			expectJsonError(await pair(codes[0]), 400, INVALID_PRESENTER_CODE);
			for (const code of codes.slice(1)) {
				cookieFrom(await pair(code));
			}
			cookieFrom(await pair(neighbours));
		});
	});

	describe("POST /api/presenters", () => {
		it("pairs a device that is not signed in: 204, an httpOnly SameSite=Lax Path=/ cookie holding a pr1 token, and one session_presenters row", async () => {
			const session = await liveSession();

			const res = await pair(await newCode(session.id));

			expect(res.status, res.text).toBe(204);
			const line = setCookieLine(res, PRESENTER_COOKIE_NAME) ?? "";
			const attrs = attributes(line);
			expect(attrs.has("httponly"), line).toBe(true);
			expect(attrs.get("samesite")?.toLowerCase(), line).toBe("lax");
			expect(attrs.get("path"), line).toBe("/");
			expect(attrs.has("secure"), line).toBe(false);
			const token = cookieFrom(res).slice(PRESENTER_COOKIE_NAME.length + 1);
			const [prefix, body] = token.split(".");
			expect(prefix).toBe("pr1");
			const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { r: string; s: string; e: number };
			const rows = await rowsOf(session.id);
			expect(rows).toHaveLength(1);
			expect(rows[0].revokedAt).toBeNull();
			expect(payload).toEqual({ r: rows[0].id, s: session.id, e: expect.any(Number) });
			expect(Math.abs(payload.e - (nowSeconds() + TEST_PARTICIPANT_TOKEN.ttlSeconds))).toBeLessThanOrEqual(5);
		});

		it("accepts the code with or without the dash, in any case", async () => {
			const session = await liveSession();
			const typed = [
				(code: string) => formatPresenterCode(code).toLowerCase(),
				(code: string) => code.toLowerCase(),
				(code: string) => ` ${formatPresenterCode(code)} `,
			];

			for (const spell of typed) {
				cookieFrom(await pair(spell(await newCode(session.id))));
			}
			expect(await rowsOf(session.id)).toHaveLength(3);
		});

		it("names the cookie __Host-engageed_presenter and marks it Secure under COOKIE_SECURE, and reads only that name", async () => {
			const session = await liveSession();

			const res = await pair(await newCode(session.id), secure);

			const line = setCookieLine(res, SECURE_PRESENTER_COOKIE_NAME) ?? "";
			expect(attributes(line).has("secure"), line).toBe(true);
			expect(attributes(line).get("path"), line).toBe("/");
			const cookie = cookieFrom(res, SECURE_PRESENTER_COOKIE_NAME);
			expect((await presenterScreen(cookie, secure)).status).toBe(200);
			const plain = `${PRESENTER_COOKIE_NAME}=${cookie.slice(SECURE_PRESENTER_COOKIE_NAME.length + 1)}`;
			expectJsonError(await presenterScreen(plain, secure), 401, NOT_PAIRED);
		});

		it("is single use: the same code again is 400 INVALID_PRESENTER_CODE, sets no cookie and adds no row", async () => {
			const session = await liveSession();
			const code = await newCode(session.id);
			cookieFrom(await pair(code));

			const again = await pair(formatPresenterCode(code));

			expectJsonError(again, 400, INVALID_PRESENTER_CODE);
			expect(setCookies(again).filter((line) => line.includes("presenter"))).toEqual([]);
			expect(await rowsOf(session.id)).toHaveLength(1);
		});

		it("lets exactly one of two concurrent pairings with one code win", async () => {
			const session = await liveSession();

			for (let round = 0; round < 3; round++) {
				const code = await newCode(session.id);
				const results = await Promise.all([pair(code), pair(code)]);
				expect(results.map((res) => res.status).sort(), results.map((res) => res.text).join(" | ")).toEqual([204, 400]);
			}
			expect(await rowsOf(session.id)).toHaveLength(3);
		});

		it("answers a wrong, an expired, a used and an ended session's code with one identical 400", async () => {
			const used = await newCode((await liveSession()).id);
			cookieFrom(await pair(used));
			const endedSession = await liveSession();
			const ofEnded = await newCode(endedSession.id);
			await endSession(endedSession.id);
			const expiringSession = await liveSession(expiring);
			const expiringResponse = await askForCode(expiringSession.id, expiring.ada, expiring);
			expect(expiringResponse.status, expiringResponse.text).toBe(201);
			const { code: expired, expiresAt } = presenterCodeResponseSchema.parse(expiringResponse.body);
			expect(Date.parse(expiresAt) / 1000 - nowSeconds()).toBeLessThanOrEqual(2);
			await sleep(1_500);

			const wrong = await pair(unissuedCode());
			expectJsonError(wrong, 400, INVALID_PRESENTER_CODE);
			for (const refused of [await pair(expired, expiring), await pair(used), await pair(ofEnded)]) {
				expect(snapshot(refused)).toEqual(snapshot(wrong));
				expect(setCookies(refused).filter((line) => line.includes("presenter"))).toEqual([]);
			}
			expect(await rowsOf(endedSession.id)).toHaveLength(0);
			expect(await rowsOf(expiringSession.id)).toHaveLength(0);
		});

		it.each([
			["no code", {}, PRESENTER_CODE_REQUIRED],
			["a code that is not a string", { code: 12345678 }, PRESENTER_CODE_REQUIRED],
			["an empty code", { code: " - " }, PRESENTER_CODE_REQUIRED],
			["a short code", { code: "ABC" }, PRESENTER_CODE_MALFORMED],
			["letters outside the alphabet", { code: "ILO0-ILO1" }, PRESENTER_CODE_MALFORMED],
			["an extra field", { code: "ABCD-EFGH", sessionId: randomUUID() }, undefined],
		])("answers a malformed body (%s) 400 with the schema's sentence", async (_, body, message) => {
			const res = await post(main, "/api/presenters", body);

			expectJsonError(res, 400, message);
			expect(res.body.error).not.toBe(NOT_SIGNED_IN);
		});

		it("is rate limited per address by the join limit's rule: wrong codes count, and a refused attempt uses up no code", async () => {
			const code = await newCode((await liveSession(limited)).id, limited);
			const from = (address: string, attempt: string) =>
				request(limited.app).post("/api/presenters").set("X-Forwarded-For", address).send({ code: attempt });

			for (let index = 0; index < 3; index++) {
				expectJsonError(await from("198.51.100.30", unissuedCode()), 400, INVALID_PRESENTER_CODE);
			}
			const refused = await from("198.51.100.30", code);

			expectJsonError(refused, 429);
			const retryAfter = Number(refused.headers["retry-after"]);
			expect(Number.isInteger(retryAfter), String(refused.headers["retry-after"])).toBe(true);
			expect(retryAfter).toBeGreaterThanOrEqual(1);
			expect(retryAfter).toBeLessThanOrEqual(300);
			expect(setCookies(refused).filter((line) => line.includes("presenter"))).toEqual([]);
			cookieFrom(await from("198.51.100.31", code));
		});
	});

	describe("GET /api/presenters/me/screen", () => {
		it("gives a paired projector, not to be stored, the screen the owner reads", async () => {
			const session = await liveSession(main, true);
			const cookie = await paired(session.id);

			const res = await presenterScreen(cookie);

			expect(res.status, res.text).toBe(200);
			expect(res.headers["cache-control"]).toBe("no-store");
			const screen = presenterScreenResponseSchema.strict().parse(res.body).screen;
			expect(screen.sessionId).toBe(session.id);
			expect(screen.question?.id).toBe(session.currentQuestionId);
			expect(res.body).toEqual((await ownersScreen(session.id)).body);
		});

		it("shows an ended session as ended with no question", async () => {
			const session = await liveSession(main, true);
			const cookie = await paired(session.id);
			await endSession(session.id);

			const res = await presenterScreen(cookie);

			expect(res.status, res.text).toBe(200);
			const screen = presenterScreenResponseSchema.parse(res.body).screen;
			expect(screen.status).toBe("ended");
			expect(screen.question).toBeNull();
		});

		it("refuses no cookie, a bad cookie, a tampered token and a participant's token with 401", async () => {
			const session = await liveSession();
			const other = await liveSession();
			const token = (await paired(session.id)).slice(PRESENTER_COOKIE_NAME.length + 1);
			const [, body, signature] = token.split(".");
			const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as object;
			const moved = Buffer.from(JSON.stringify({ ...payload, s: other.id })).toString("base64url");
			const joined = await post(main, "/api/participants", { joinCode: session.joinCode, displayName: "Sam" });
			const participant = participantToken(joined);

			for (const cookie of [
				undefined,
				`${PRESENTER_COOKIE_NAME}=garbage`,
				`${PRESENTER_COOKIE_NAME}=pr1.${moved}.${signature}`,
				`${PRESENTER_COOKIE_NAME}=${participant}`,
				`${PARTICIPANT_COOKIE_NAME}=${participant}`,
				main.ada.cookie,
			]) {
				const res = await presenterScreen(cookie);
				expectJsonError(res, 401, NOT_PAIRED);
				expect(res.text).not.toContain(session.joinCode);
			}
		});

		it("reads the row and the session every time: a revoked row, a deleted row or a deleted session is 401, and the rows cascade", async () => {
			const table = sessionPresentersTable();
			expect(table, "@engageed/db exports schema.sessionPresenters").toBeDefined();
			const session = await liveSession();
			const doomed = await liveSession();
			const [revoked, deleted, kept, ofDoomed] = [await paired(session.id), await paired(session.id), await paired(session.id), await paired(doomed.id)];
			const idOf = (cookie: string) =>
				(JSON.parse(Buffer.from(cookie.split(".")[1], "base64url").toString("utf8")) as { r: string }).r;
			if (table === undefined) {
				return;
			}

			await postgres.db.update(table).set({ revokedAt: new Date() }).where(eq(table.id, idOf(revoked)));
			await postgres.db.delete(table).where(eq(table.id, idOf(deleted)));
			await postgres.db.delete(sessions).where(eq(sessions.id, doomed.id));

			for (const cookie of [revoked, deleted, ofDoomed]) {
				expectJsonError(await presenterScreen(cookie), 401, NOT_PAIRED);
			}
			expect((await presenterScreen(kept)).status).toBe(200);
			expect(await rowsOf(doomed.id)).toHaveLength(0);
		});
	});

	describe("a presenter cookie reaches nothing else", () => {
		it("is refused on the owner's screen route and on the participant routes, under its own name or the participant cookie's", async () => {
			const session = await liveSession(main, true);
			const cookie = await paired(session.id);
			const asParticipant = `${PARTICIPANT_COOKIE_NAME}=${cookie.slice(PRESENTER_COOKIE_NAME.length + 1)}`;

			expectJsonError(await get(main, `/api/sessions/${session.id}/screen`, cookie), 401, NOT_SIGNED_IN);
			expectJsonError(await get(main, `/api/sessions/${session.id}`, cookie), 401, NOT_SIGNED_IN);
			expectJsonError(await post(main, codesPath(session.id), {}, cookie), 401, NOT_SIGNED_IN);
			for (const path of ["/api/participants/me", "/api/participants/me/question"]) {
				expectJsonError(await get(main, path, cookie), 401);
				expectJsonError(await get(main, path, asParticipant), 401);
			}
		});
	});
});
