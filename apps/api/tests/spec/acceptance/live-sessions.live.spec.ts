import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Response } from "supertest";
import type { Redis } from "ioredis";
import { z } from "zod";
import { and, asc, count, eq, ne, sql } from "drizzle-orm";
import { collections, databaseNow, participants, questions, responses, sessions } from "@engageed/db";
import { collectionResponseSchema, errorResponseSchema, JOIN_CODE_LENGTH, type QuestionEnvelope as Question, sessionSchema, type Session } from "@engageed/shared";
import { type McqQuestion } from "@engageed/plugin-mcq";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createFakeOidc } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import {
	http,
	JOIN_CODE_PATTERN,
	loadLiveSessionSeams,
	randomJoinCode,
	type Replica,
	seamProblems,
	startReplica,
	type LiveSessionSeams,
} from "../../support/live-sessions";
import { createQuestion, mcqInput } from "../../support/questions";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";
import { insertPinnedResponse } from "../../support/pins";

// Acceptance tests for F6 "live sessions" (REST, rules 1-15), written from the
// acceptance criteria and packages/shared/src/sessions.ts before any
// implementation. Two API replicas (each its own app, Valkey connection and
// http server) share a throwaway Postgres database and a Valkey key prefix,
// as two API containers would. The app is wired from the seams documented in
// tests/support/live-sessions.ts. Skipped when Postgres or Valkey does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("live sessions acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const SESSION_NOT_FOUND = "Session not found.";
const QUESTION_NOT_FOUND = "Question not found.";
const SESSION_ENDED = "This session has ended.";
const LIVE_SESSION_NO_DELETE = "End the live session before deleting this collection.";
// F5's messages for a question that is open in a session.
const QUESTION_OPEN_NO_EDIT = "This question is open in a session and can no longer be changed.";
const QUESTION_OPEN_NO_DELETE = "This question is open in a session and cannot be deleted.";

/** The shared response schema, strict at every level: an ownerId or any other extra field fails. */
const strictSessionResponse = z.object({ session: sessionSchema.strict() }).strict();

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

function parsedSession(res: Response, status: number): Session {
	expect(res.status, `body ${res.text}`).toBe(status);
	return strictSessionResponse.parse(res.body).session;
}

describe.skipIf(!reachable)("live sessions acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const oidc = createFakeOidc();
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let seams: LiveSessionSeams;
	let one: Replica;
	let two: Replica;

	const replica = async (options: { newJoinCode?: () => string } = {}) => {
		const started = await startReplica({
			postgres,
			redisUrl,
			keyPrefix,
			oidc,
			seams,
			connections,
			store: options.newJoinCode ? { newJoinCode: options.newJoinCode } : undefined,
		});
		replicas.push(started);
		return started;
	};

	beforeAll(async () => {
		seams = await loadLiveSessionSeams();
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

	// Postgres's whole-row text, which has no builder: it keeps the timestamps' microseconds that a Date would drop.
	const sessionText = sql<string>`${sessions}::text`;
	/** Every column of a session row as text: for "unchanged" comparisons. */
	const sessionRow = async (id: string) =>
		(await postgres.db.select({ row: sessionText }).from(sessions).where(eq(sessions.id, id)))[0]?.row;
	const sessionsOf = async (collectionId: string) =>
		postgres.db
			.select({ id: sessions.id, status: sessions.status })
			.from(sessions)
			.where(eq(sessions.collectionId, collectionId))
			.orderBy(asc(sessions.createdAt));
	const everyRowOf = async (collectionId: string) => ({
		collection: await postgres.db
			.select({ row: sql<string>`${collections}::text` })
			.from(collections)
			.where(eq(collections.id, collectionId)),
		questions: await postgres.db
			.select({ row: sql<string>`${questions}::text` })
			.from(questions)
			.where(eq(questions.collectionId, collectionId))
			.orderBy(asc(questions.id)),
		sessions: await postgres.db
			.select({ row: sessionText })
			.from(sessions)
			.where(eq(sessions.collectionId, collectionId))
			.orderBy(asc(sessions.id)),
	});

	// REST calls, each through whichever replica is given.
	const start = (r: Replica, collectionId: string, who: SignedInInstructor, body: unknown = {}) =>
		http(r).post(`/api/collections/${collectionId}/sessions`).set("Cookie", who.cookie).send(body as object);
	const read = (r: Replica, sessionId: string, who: SignedInInstructor) =>
		http(r).get(`/api/sessions/${sessionId}`).set("Cookie", who.cookie);
	const setCurrent = (r: Replica, sessionId: string, who: SignedInInstructor, body: unknown) =>
		http(r).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send(body as object);
	const end = (r: Replica, sessionId: string, who: SignedInInstructor, body: unknown = {}) =>
		http(r).post(`/api/sessions/${sessionId}/end`).set("Cookie", who.cookie).send(body as object);
	const deleteCollection = (r: Replica, collectionId: string, who: SignedInInstructor) =>
		http(r).delete(`/api/collections/${collectionId}`).set("Cookie", who.cookie).send({});

	async function instructor(name: string) {
		return signIn(one.app, oidc, name);
	}

	/** A collection of `who`'s with `n` MCQs. */
	async function collectionWith(who: SignedInInstructor, n: number, title = "Week 6") {
		const res = await http(one).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201);
		const collection = collectionResponseSchema.parse(res.body).collection;
		const questions: McqQuestion[] = [];
		for (let i = 0; i < n; i++) {
			questions.push((await createQuestion(one.app, who, collection.id, mcqInput(`Question ${i + 1}?`))) as McqQuestion);
		}
		return { collection, questions };
	}

	async function started(who: SignedInInstructor, n = 2, title?: string) {
		const seeded = await collectionWith(who, n, title);
		const session = parsedSession(await start(one, seeded.collection.id, who), 201);
		return { ...seeded, session };
	}

	it("loads the F6 seams (createLiveSessionStore, the two session routers, createRealtime)", () => {
		expect(seamProblems()).toEqual([]);
	});

	describe("rule 1: starting a session", () => {
		it("answers 201 { session }: live, no question open, started now, not ended, a join code and the collection's title", async () => {
			const ada = await instructor("Ada");
			const { collection } = await collectionWith(ada, 1, "Thermodynamics");
			const before = Date.now();

			const session = parsedSession(await start(two, collection.id, ada), 201);

			expect(session).toMatchObject({
				collectionId: collection.id,
				collectionTitle: "Thermodynamics",
				status: "live",
				currentQuestionId: null,
				questionPhase: null,
				answerRevealed: false,
				endedAt: null,
			});
			expect(session.joinCode).toHaveLength(JOIN_CODE_LENGTH);
			expect(session.joinCode).toMatch(JOIN_CODE_PATTERN);
			expect(Date.parse(session.startedAt)).toBeGreaterThanOrEqual(before - 5000);
			expect(Date.parse(session.startedAt)).toBeLessThanOrEqual(Date.now() + 5000);
			expect(Date.parse(session.updatedAt)).toBeGreaterThanOrEqual(before - 5000);
			expect(Date.parse(session.updatedAt)).toBeLessThanOrEqual(Date.now() + 5000);
			expect(
				await postgres.db
					.select({ owner_id: sessions.ownerId, status: sessions.status })
					.from(sessions)
					.where(eq(sessions.id, session.id)),
			).toEqual([
				{ owner_id: ada.id, status: "live" },
			]);
		});

		it("only ever makes join codes of the contract's alphabet and length", async () => {
			const ada = await instructor("Ada");
			const codes = new Set<string>();
			for (let i = 0; i < 12; i++) {
				const { session } = await started(ada, 1);
				expect(session.joinCode).toMatch(JOIN_CODE_PATTERN);
				codes.add(session.joinCode);
			}
			expect(codes.size).toBe(12);
		});

		it("can start a new session once the previous one has ended", async () => {
			const ada = await instructor("Ada");
			const { collection, session } = await started(ada);
			parsedSession(await end(one, session.id, ada), 200);

			const next = parsedSession(await start(two, collection.id, ada), 201);
			expect(next.id).not.toBe(session.id);
			expect(next.status).toBe("live");
		});
	});

	describe("rule 2: at most one live session per collection", () => {
		it("answers 200 with the live session when one exists, creating nothing", async () => {
			const ada = await instructor("Ada");
			const { collection, questions, session } = await started(ada);
			parsedSession(await setCurrent(one, session.id, ada, { questionId: questions[1].id }), 200);
			const live = parsedSession(await read(one, session.id, ada), 200);

			const again = parsedSession(await start(two, collection.id, ada), 200);

			expect(again).toEqual(live);
			expect(await sessionsOf(collection.id)).toEqual([{ id: session.id, status: "live" }]);
		});

		it("creates exactly one when several starts race across both replicas", async () => {
			const ada = await instructor("Ada");
			for (let round = 0; round < 5; round++) {
				const { collection } = await collectionWith(ada, 1, `Race ${round}`);
				const results = await Promise.all(
					Array.from({ length: 8 }, (_, i) => start(i % 2 === 0 ? one : two, collection.id, ada)),
				);

				const statuses = results.map((res) => res.status).sort();
				expect(statuses, results.map((res) => res.text).join("\n")).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);
				const ids = new Set(results.map((res) => strictSessionResponse.parse(res.body).session.id));
				expect(ids.size).toBe(1);
				expect(
					await postgres.db
						.select({ n: count() })
						.from(sessions)
						.where(and(eq(sessions.collectionId, collection.id), ne(sessions.status, "ended"))),
				).toEqual([{ n: 1 }]);
			}
		});
	});

	describe("rule 3: a collection with no questions", () => {
		it("answers 409 { error } and starts nothing", async () => {
			const ada = await instructor("Ada");
			const { collection } = await collectionWith(ada, 0);

			expectJsonError(await start(one, collection.id, ada), 409);
			expect(await sessionsOf(collection.id)).toEqual([]);
		});

		it("also once its last question has been deleted", async () => {
			const ada = await instructor("Ada");
			const { collection, questions } = await collectionWith(ada, 1);
			await http(one)
				.delete(`/api/collections/${collection.id}/questions/${questions[0].id}`)
				.set("Cookie", ada.cookie)
				.send({})
				.expect(204);

			expectJsonError(await start(two, collection.id, ada), 409);
			expect(await sessionsOf(collection.id)).toEqual([]);
		});
	});

	describe("rule 4: who may start, and with what body", () => {
		it("gives another instructor's, a missing and a malformed collection the collection routes' 404", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { collection: bobs } = await collectionWith(bob, 1, "Bob's");
			const bobsRows = await everyRowOf(bobs.id);
			const missingId = randomUUID();
			const reference = await http(one).get(`/api/collections/${missingId}`).set("Cookie", ada.cookie);
			expectJsonError(reference, 404, "Collection not found.");

			for (const id of [bobs.id, missingId, "abc", "not-a-uuid-at-all"]) {
				const res = await start(one, id, ada);
				expectJsonError(res, 404);
				expect(snapshot(res), id).toEqual(snapshot(reference));
				expect(res.text).not.toContain("Bob's");
			}
			expect(await everyRowOf(bobs.id)).toEqual(bobsRows);
		});

		it("answers 400 { error } to a body other than {} and starts nothing", async () => {
			const ada = await instructor("Ada");
			const { collection } = await collectionWith(ada, 1);

			for (const body of [{ collectionId: collection.id }, { status: "ended" }, [], ["x"]]) {
				expectJsonError(await start(one, collection.id, ada, body), 400);
			}
			expect(await sessionsOf(collection.id)).toEqual([]);
		});
	});

	describe("rule 5: join codes", () => {
		it("retries with a new code when the one drawn is held by a session that has not ended", async () => {
			const ada = await instructor("Ada");
			const { collection: other } = await collectionWith(ada, 1, "Holds TAKEN2");
			await postgres.db
				.insert(sessions)
				.values({ ownerId: ada.id, collectionId: other.id, joinCode: "TAKEN2", status: "live", startedAt: databaseNow() });
			const drawn: string[] = [];
			const queue = ["TAKEN2", "FRESH3"];
			const rigged = await replica({
				newJoinCode: () => {
					const code = queue.shift() ?? randomJoinCode();
					drawn.push(code);
					return code;
				},
			});
			const { collection } = await collectionWith(ada, 1);

			const session = parsedSession(await start(rigged, collection.id, ada), 201);

			expect(session.joinCode).toBe("FRESH3");
			expect(drawn.slice(0, 2)).toEqual(["TAKEN2", "FRESH3"]);
			expect(await postgres.db.select({ n: count() }).from(sessions).where(eq(sessions.joinCode, "TAKEN2"))).toEqual([{ n: 1 }]);
		});

		it("reuses a code that only an ended session holds", async () => {
			const ada = await instructor("Ada");
			const { collection: other } = await collectionWith(ada, 1, "Held REUSE4");
			await postgres.db.insert(sessions).values({
				ownerId: ada.id,
				collectionId: other.id,
				joinCode: "REUSE4",
				status: "ended",
				startedAt: databaseNow(),
				endedAt: databaseNow(),
			});
			const rigged = await replica({ newJoinCode: () => "REUSE4" });
			const { collection } = await collectionWith(ada, 1);

			expect(parsedSession(await start(rigged, collection.id, ada), 201).joinCode).toBe("REUSE4");
		});
	});

	describe("rule 6: reading a session", () => {
		it("answers 200 { session } to its owner on either replica, with the collection's current title", async () => {
			const ada = await instructor("Ada");
			const { collection, session } = await started(ada, 1, "Before");

			expect(parsedSession(await read(two, session.id, ada), 200)).toEqual(session);
			expect(parsedSession(await read(one, session.id.toUpperCase(), ada), 200)).toEqual(session);

			await http(one).patch(`/api/collections/${collection.id}`).set("Cookie", ada.cookie).send({ title: "After" }).expect(200);
			expect(parsedSession(await read(two, session.id, ada), 200)).toEqual({ ...session, collectionTitle: "After" });
		});

		it("answers the same 404 to another instructor, for a missing session and for a malformed id", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { session } = await started(ada);

			const theirs = await read(one, session.id, bob);
			expectJsonError(theirs, 404, SESSION_NOT_FOUND);
			for (const id of [randomUUID(), "abc", "1' or '1'='1"]) {
				const res = await read(two, id, bob);
				expectJsonError(res, 404, SESSION_NOT_FOUND);
				expect(snapshot(res)).toEqual(snapshot(theirs));
			}
			expect(theirs.text).not.toContain(session.joinCode);
		});
	});

	describe("rule 7: opening and closing a question", () => {
		it("opens a question, replaces it with another, and closes it with null", async () => {
			const ada = await instructor("Ada");
			const { questions: [q1, q2], session } = await started(ada);

			const opened = parsedSession(await setCurrent(one, session.id, ada, { questionId: q1.id }), 200);
			expect(opened).toEqual({ ...session, currentQuestionId: q1.id, questionPhase: "open", updatedAt: opened.updatedAt });
			expect(Date.parse(opened.updatedAt)).toBeGreaterThan(Date.parse(session.updatedAt));
			expect(parsedSession(await read(two, session.id, ada), 200)).toEqual(opened);

			const replaced = parsedSession(await setCurrent(two, session.id, ada, { questionId: q2.id }), 200);
			expect(replaced.currentQuestionId).toBe(q2.id);
			expect(Date.parse(replaced.updatedAt)).toBeGreaterThan(Date.parse(opened.updatedAt));
			expect(
				await postgres.db
					.select({ current_question_id: sessions.currentQuestionId })
					.from(sessions)
					.where(eq(sessions.id, session.id)),
			).toEqual([
				{ current_question_id: q2.id },
			]);

			const closed = parsedSession(await setCurrent(one, session.id, ada, { questionId: null }), 200);
			expect(closed).toEqual({ ...session, currentQuestionId: null, updatedAt: closed.updatedAt });
			expect(Date.parse(closed.updatedAt)).toBeGreaterThan(Date.parse(replaced.updatedAt));
		});

		it("accepts a question id in upper case and answers with it in lower case", async () => {
			const ada = await instructor("Ada");
			const { questions: [q1], session } = await started(ada, 1);

			expect(parsedSession(await setCurrent(one, session.id, ada, { questionId: q1.id.toUpperCase() }), 200).currentQuestionId).toBe(q1.id);
		});

		it("answers 400 { error } to a body that is not { questionId: uuid | null }, changing nothing", async () => {
			const ada = await instructor("Ada");
			const { questions: [q1], session } = await started(ada, 1);
			parsedSession(await setCurrent(one, session.id, ada, { questionId: q1.id }), 200);
			const before = await sessionRow(session.id);

			for (const body of [{}, { questionId: "abc" }, { questionId: 7 }, { question: q1.id }, []]) {
				expectJsonError(await setCurrent(one, session.id, ada, body), 400);
			}
			expect(await sessionRow(session.id)).toBe(before);
		});
	});

	describe("rule 8: only a question of the session's own collection", () => {
		it("answers 404 'Question not found.' for another collection's question, a missing one and another instructor's, leaving the session unchanged", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { questions: [q1], session } = await started(ada, 1);
			const { questions: [elsewhere] } = await collectionWith(ada, 1, "Ada's other collection");
			const { questions: [bobs] } = await collectionWith(bob, 1, "Bob's");
			parsedSession(await setCurrent(one, session.id, ada, { questionId: q1.id }), 200);
			const before = await sessionRow(session.id);

			for (const questionId of [elsewhere.id, randomUUID(), bobs.id]) {
				expectJsonError(await setCurrent(two, session.id, ada, { questionId }), 404, QUESTION_NOT_FOUND);
			}
			expect(await sessionRow(session.id)).toBe(before);
			expect(parsedSession(await read(one, session.id, ada), 200).currentQuestionId).toBe(q1.id);
		});
	});

	describe("rule 9: ending a session", () => {
		it("answers 200 ended, endedAt set and the open question closed; ending again changes nothing", async () => {
			const ada = await instructor("Ada");
			const { questions: [q1], session } = await started(ada);
			const opened = parsedSession(await setCurrent(one, session.id, ada, { questionId: q1.id }), 200);
			const before = Date.now();

			const ended = parsedSession(await end(two, session.id, ada), 200);
			expect(Date.parse(ended.updatedAt)).toBeGreaterThan(Date.parse(opened.updatedAt));
			expect(ended).toMatchObject({ id: session.id, status: "ended", currentQuestionId: null, joinCode: session.joinCode, startedAt: session.startedAt });
			expect(ended.endedAt).not.toBeNull();
			expect(Date.parse(ended.endedAt ?? "")).toBeGreaterThanOrEqual(before - 5000);
			const row = await sessionRow(session.id);

			const again = parsedSession(await end(one, session.id, ada), 200);
			expect(again).toEqual(ended);
			expect(await sessionRow(session.id)).toBe(row);
			expect(parsedSession(await read(one, session.id, ada), 200)).toEqual(ended);
		});

		it("answers 400 { error } to a body other than {}", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada, 1);

			for (const body of [{ status: "ended" }, []]) {
				expectJsonError(await end(one, session.id, ada, body), 400);
			}
			expect(parsedSession(await read(one, session.id, ada), 200).status).toBe("live");
		});
	});

	describe("rule 10: an ended session cannot open or close questions", () => {
		it("answers 409 'This session has ended.' and changes nothing", async () => {
			const ada = await instructor("Ada");
			const { questions: [q1], session } = await started(ada);
			parsedSession(await end(one, session.id, ada), 200);
			const row = await sessionRow(session.id);

			expectJsonError(await setCurrent(one, session.id, ada, { questionId: q1.id }), 409, SESSION_ENDED);
			expectJsonError(await setCurrent(two, session.id, ada, { questionId: null }), 409, SESSION_ENDED);
			expect(await sessionRow(session.id)).toBe(row);
		});
	});

	describe("rule 11: another instructor cannot touch a session", () => {
		it("gives B the missing-session 404 for reading, setting the question and ending A's session, and A's session is unchanged", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { questions: [q1, q2], session } = await started(ada);
			parsedSession(await setCurrent(one, session.id, ada, { questionId: q1.id }), 200);
			const before = await sessionRow(session.id);
			const missing = randomUUID();

			const pairs: [Response, Response][] = [
				[await read(two, session.id, bob), await read(two, missing, bob)],
				[await setCurrent(two, session.id, bob, { questionId: q2.id }), await setCurrent(two, missing, bob, { questionId: q2.id })],
				[await setCurrent(one, session.id, bob, { questionId: null }), await setCurrent(one, missing, bob, { questionId: null })],
				[await end(one, session.id, bob), await end(one, missing, bob)],
			];
			for (const [theirs, nobodys] of pairs) {
				expectJsonError(theirs, 404, SESSION_NOT_FOUND);
				expect(snapshot(theirs)).toEqual(snapshot(nobodys));
			}

			expect(await sessionRow(session.id)).toBe(before);
			expect(parsedSession(await read(one, session.id, ada), 200)).toMatchObject({ status: "live", currentQuestionId: q1.id });
		});

		it("gives B 404, not 409, for A's ended session", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { questions: [q1], session } = await started(ada);
			parsedSession(await end(one, session.id, ada), 200);

			expectJsonError(await setCurrent(one, session.id, bob, { questionId: q1.id }), 404, SESSION_NOT_FOUND);
			expectJsonError(await end(one, session.id, bob), 404, SESSION_NOT_FOUND);
		});

		it("gives B 404 for a malformed session id on every route", async () => {
			const bob = await instructor("Bob");
			for (const res of [
				await read(one, "abc", bob),
				await setCurrent(one, "abc", bob, { questionId: null }),
				await end(one, "abc", bob),
			]) {
				expectJsonError(res, 404, SESSION_NOT_FOUND);
			}
		});
	});

	describe("rule 12: updated_at", () => {
		it("moves strictly forward on opening, closing and ending, even when the stored value is ahead of the clock", async () => {
			const ada = await instructor("Ada");
			const { questions: [q1], session } = await started(ada, 1);
			// The stored value as Postgres formats it in UTC to the millisecond; a formatting function with no builder.
			const updatedAt = async () =>
				(
					await postgres.db
						.select({ t: sql<string>`to_char(${sessions.updatedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS')` })
						.from(sessions)
						.where(eq(sessions.id, session.id))
				)[0].t;
			await postgres.db
				.update(sessions)
				.set({ updatedAt: new Date("2099-01-01T00:00:00Z") })
				.where(eq(sessions.id, session.id));

			// The session each change answers with carries the stored value.
			const opened = parsedSession(await setCurrent(one, session.id, ada, { questionId: q1.id }), 200);
			expect(await updatedAt()).toBe("2099-01-01T00:00:00.001");
			expect(Date.parse(opened.updatedAt)).toBe(Date.parse("2099-01-01T00:00:00.001Z"));
			const closed = parsedSession(await setCurrent(one, session.id, ada, { questionId: null }), 200);
			expect(await updatedAt()).toBe("2099-01-01T00:00:00.002");
			expect(Date.parse(closed.updatedAt)).toBe(Date.parse("2099-01-01T00:00:00.002Z"));
			const ended = parsedSession(await end(one, session.id, ada), 200);
			expect(await updatedAt()).toBe("2099-01-01T00:00:00.003");
			expect(Date.parse(ended.updatedAt)).toBe(Date.parse("2099-01-01T00:00:00.003Z"));
			expect(parsedSession(await read(two, session.id, ada), 200)).toEqual(ended);
		});
	});

	describe("rule 13: a question is editable again once closed or its session ends", () => {
		it("refuses edits and deletes while it is open, and allows them after closing, replacing or ending", async () => {
			const ada = await instructor("Ada");
			const { collection, questions: [q1, q2], session } = await started(ada);
			const questionUrl = (q: Question) => `/api/collections/${collection.id}/questions/${q.id}`;
			const edit = (q: Question, prompt: string) => http(two).put(questionUrl(q)).set("Cookie", ada.cookie).send(mcqInput(prompt));
			const remove = (q: Question) => http(two).delete(questionUrl(q)).set("Cookie", ada.cookie).send({});

			parsedSession(await setCurrent(one, session.id, ada, { questionId: q1.id }), 200);
			expectJsonError(await edit(q1, "Changed while open?"), 409, QUESTION_OPEN_NO_EDIT);
			expectJsonError(await remove(q1), 409, QUESTION_OPEN_NO_DELETE);

			parsedSession(await setCurrent(one, session.id, ada, { questionId: null }), 200);
			expect((await edit(q1, "Changed after closing?")).status).toBe(200);

			parsedSession(await setCurrent(one, session.id, ada, { questionId: q1.id }), 200);
			parsedSession(await setCurrent(one, session.id, ada, { questionId: q2.id }), 200);
			expect((await edit(q1, "Changed after another opened?")).status).toBe(200);
			expectJsonError(await remove(q2), 409, QUESTION_OPEN_NO_DELETE);

			parsedSession(await end(one, session.id, ada), 200);
			expect((await edit(q2, "Changed after the end?")).status).toBe(200);
			expect((await remove(q2)).status).toBe(204);
		});
	});

	describe("rule 14: deleting a collection whose sessions have all ended", () => {
		it("answers 204 and deletes those sessions, their participants and responses with it", async () => {
			const ada = await instructor("Ada");
			const { collection, questions: [q1], session } = await started(ada);
			parsedSession(await end(one, session.id, ada), 200);
			const second = parsedSession(await start(one, collection.id, ada), 201);
			parsedSession(await end(two, second.id, ada), 200);
			const [participant] = await postgres.db
				.insert(participants)
				.values({ sessionId: session.id, displayName: "Sam" })
				.returning({ id: participants.id });
			await insertPinnedResponse(postgres.db, {
				sessionId: session.id,
				collectionId: collection.id,
				participantId: participant.id,
				questionId: q1.id,
				answer: { optionIds: [q1.content.options[0].id] },
			});
			const { collection: kept, session: keptSession } = await started(ada, 1, "Kept");
			parsedSession(await end(one, keptSession.id, ada), 200);

			const res = await deleteCollection(two, collection.id, ada);
			expect(res.status, res.text).toBe(204);

			expect(await everyRowOf(collection.id)).toEqual({ collection: [], questions: [], sessions: [] });
			expect(
				await postgres.db.select({ id: participants.id }).from(participants).where(eq(participants.sessionId, session.id)),
			).toEqual([]);
			expect(await postgres.db.select({ id: responses.id }).from(responses).where(eq(responses.sessionId, session.id))).toEqual([]);
			expectJsonError(await read(one, session.id, ada), 404, SESSION_NOT_FOUND);
			expect(parsedSession(await read(one, keptSession.id, ada), 200).collectionId).toBe(kept.id);
		});
	});

	describe("rule 15: deleting a collection with a live session", () => {
		it("answers 409 'End the live session before deleting this collection.' and deletes nothing, ended sessions included", async () => {
			const ada = await instructor("Ada");
			const { collection, questions: [q1], session: first } = await started(ada);
			parsedSession(await end(one, first.id, ada), 200);
			const live = parsedSession(await start(one, collection.id, ada), 201);
			parsedSession(await setCurrent(one, live.id, ada, { questionId: q1.id }), 200);
			const before = await everyRowOf(collection.id);

			expectJsonError(await deleteCollection(two, collection.id, ada), 409, LIVE_SESSION_NO_DELETE);
			expect(await everyRowOf(collection.id)).toEqual(before);

			parsedSession(await end(two, live.id, ada), 200);
			expect((await deleteCollection(one, collection.id, ada)).status).toBe(204);
			expect(await everyRowOf(collection.id)).toEqual({ collection: [], questions: [], sessions: [] });
		});

		it("still gives another instructor the 404, never the 409", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { collection } = await started(ada);
			const before = await everyRowOf(collection.id);

			const theirs = await deleteCollection(one, collection.id, bob);
			expect(snapshot(theirs)).toEqual(snapshot(await deleteCollection(one, randomUUID(), bob)));
			expectJsonError(theirs, 404, "Collection not found.");
			expect(await everyRowOf(collection.id)).toEqual(before);
		});

		it("never loses a session that goes live while the delete runs", async () => {
			const ada = await instructor("Ada");
			for (let round = 0; round < 15; round++) {
				const { collection, session } = await started(ada, 1, `Race ${round}`);
				parsedSession(await end(one, session.id, ada), 200);

				const [starting, deleting] = await Promise.all([start(one, collection.id, ada), deleteCollection(two, collection.id, ada)]);

				expect([201, 404], starting.text).toContain(starting.status);
				expect([204, 409], deleting.text).toContain(deleting.status);
				if (starting.status === 201) {
					expectJsonError(deleting, 409, LIVE_SESSION_NO_DELETE);
					const live = strictSessionResponse.parse(starting.body).session;
					expect(parsedSession(await read(two, live.id, ada), 200).status).toBe("live");
					parsedSession(await end(one, live.id, ada), 200);
				} else {
					expect(deleting.status).toBe(204);
					expect(await everyRowOf(collection.id)).toEqual({ collection: [], questions: [], sessions: [] });
				}
			}
		});
	});
});
