import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import type { Express } from "express";
import request, { type Response } from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	collections,
	participants,
	questions,
	questionVersions,
	responses,
	sessionQuestions,
	sessions,
	touchUpdatedAt,
} from "@engageed/db";
import { createServerRegistry } from "@engageed/plugin-sdk/server";
import { SHORT_TYPE, shortPlugin } from "@engageed/plugin-sdk/testing";
import { mcqServerPlugin } from "@engageed/plugins";
import {
	INVALID_SESSION_HISTORY_CURSOR,
	questionResultsResponseSchema,
	SESSION_HISTORY_PAGE_SIZE,
	sessionHistoryResponseSchema,
	sessionQuestionsResponseSchema,
	sessionResponseSchema,
	type Session,
	type SessionSummary,
} from "@engageed/shared";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { createPluginApp } from "../../support/plugins";
import { mcqInput } from "../../support/questions";
import { createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../support/services";

// F17, slice api: a collection's session history and what one session showed,
// over the real app and a throwaway Postgres. Sessions that took place in the
// past are written straight to the tables, as nothing but the clock can make
// them. Skipped when Postgres does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

const MCQ_TYPE = "io.github.m-messer.engageed.mcq";
const REMOVED_TYPE = "com.example.removed";
const OTHER_ANSWER_TYPE = "io.github.m-messer.engageed.short";
const STUDENT_NAME = "Zebulon Quillfeather";
const STUDENT_ANSWER = "the-secret-raw-answer-7731";

describe.runIf(servicesRequired && !reachable)("session history (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("session history", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let app: Express;
	let ada: SignedInInstructor;
	let bob: SignedInInstructor;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		const built = createPluginApp({ postgres, registry: createServerRegistry([mcqServerPlugin, shortPlugin]) });
		app = built.app;
		ada = await signIn(app, built.oidc, "Ada");
		bob = await signIn(app, built.oidc, "Bob");
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	const as = (who: SignedInInstructor, method: "get" | "post" | "put" | "delete", path: string, body: object = {}) =>
		request(app)[method](path).set("Cookie", who.cookie).set("Content-Type", "application/json").send(method === "get" ? undefined : body);

	const historyPath = (collectionId: string, query = "") => `/api/collections/${collectionId}/sessions${query}`;
	const pinsPath = (sessionId: string) => `/api/sessions/${sessionId}/questions`;

	async function newCollection(who = ada): Promise<string> {
		const created = await as(who, "post", "/api/collections", { title: "Week 9" });
		expect(created.status, created.text).toBe(201);
		return created.body.collection.id;
	}

	async function mcqQuestion(collectionId: string, prompt: string): Promise<string> {
		const created = await as(ada, "post", `/api/collections/${collectionId}/questions`, mcqInput(prompt));
		expect(created.status, created.text).toBe(201);
		return created.body.question.id;
	}

	/** A session that has ended, written as it would stand afterwards, with the start given. */
	async function endedSession(collectionId: string, startedAt: Date): Promise<string> {
		const [{ ownerId }] = await postgres.db.select({ ownerId: collections.ownerId }).from(collections).where(eq(collections.id, collectionId));
		const [{ id }] = await postgres.db
			.insert(sessions)
			.values({
				ownerId,
				collectionId,
				joinCode: randomUUID().slice(0, 8).toUpperCase(),
				status: "ended",
				startedAt,
				endedAt: new Date(startedAt.getTime() + 60_000),
			})
			.returning({ id: sessions.id });
		return id;
	}

	async function liveSession(collectionId: string): Promise<Session> {
		const started = await as(ada, "post", `/api/collections/${collectionId}/sessions`, {});
		expect(started.status, started.text).toBe(201);
		return sessionResponseSchema.parse(started.body).session;
	}

	async function student(sessionId: string, displayName = "Sam"): Promise<string> {
		const [{ id }] = await postgres.db.insert(participants).values({ sessionId, displayName }).returning({ id: participants.id });
		return id;
	}

	type StoredShape = { type?: string; prompt?: string; content?: unknown; contentVersion?: number; position: number; deleted?: boolean };

	/** A question written straight to the head, as a collection of an older or different install would hold it. */
	async function storedQuestion(collectionId: string, shape: StoredShape): Promise<string> {
		const [{ id }] = await postgres.db
			.insert(questions)
			.values({
				collectionId,
				type: shape.type ?? MCQ_TYPE,
				prompt: shape.prompt ?? `Question at ${shape.position}`,
				content: shape.content ?? { allowMultiple: false, options: [{ id: randomUUID(), text: "A", correct: true }, { id: randomUUID(), text: "B", correct: false }] },
				contentVersion: shape.contentVersion ?? 1,
				position: shape.position,
				deletedAt: shape.deleted ? new Date() : null,
			})
			.returning({ id: questions.id });
		return id;
	}

	/**
	 * Pins the question's head to the session as a version of its own, as the
	 * session's first open of it would: shown after every question the session
	 * has pinned so far, at the place the question has in its collection now.
	 */
	async function pin(sessionId: string, collectionId: string, questionId: string): Promise<string> {
		const [head] = await postgres.db.select().from(questions).where(eq(questions.id, questionId));
		const earlier = await postgres.db.select({ questionId: sessionQuestions.questionId }).from(sessionQuestions).where(eq(sessionQuestions.sessionId, sessionId));
		const [latest] = await postgres.db
			.select({ number: questionVersions.number })
			.from(questionVersions)
			.where(eq(questionVersions.questionId, questionId))
			.orderBy(desc(questionVersions.number))
			.limit(1);
		const [{ id: versionId }] = await postgres.db
			.insert(questionVersions)
			.values({
				questionId,
				collectionId,
				number: (latest?.number ?? 0) + 1,
				type: head.type,
				prompt: head.prompt,
				content: head.content,
				contentVersion: head.contentVersion,
				explanation: head.explanation,
			})
			.returning({ id: questionVersions.id });
		await postgres.db.insert(sessionQuestions).values({
			sessionId,
			collectionId,
			questionId,
			questionVersionId: versionId,
			shownSequence: earlier.length + 1,
			positionWhenShown: head.position,
		});
		return versionId;
	}

	async function answer(sessionId: string, collectionId: string, participantId: string, questionId: string, versionId: string): Promise<void> {
		await postgres.db.insert(responses).values({
			sessionId,
			collectionId,
			participantId,
			questionId,
			questionVersionId: versionId,
			answer: { type: OTHER_ANSWER_TYPE, text: STUDENT_ANSWER },
		});
	}

	/** Every row the history reads, to show a refused request left them as they were. */
	async function tables(collectionId: string) {
		return {
			sessions: await postgres.db.select().from(sessions).where(eq(sessions.collectionId, collectionId)).orderBy(sessions.id),
			questions: await postgres.db.select().from(questions).where(eq(questions.collectionId, collectionId)).orderBy(questions.id),
			pins: await postgres.db.select().from(sessionQuestions).where(eq(sessionQuestions.collectionId, collectionId)).orderBy(sessionQuestions.questionId),
		};
	}

	const NOON = Date.UTC(2026, 8, 1, 12, 0, 0);
	const minutes = (count: number) => new Date(NOON + count * 60_000);

	function expectNotFound(found: Response, missing: Response): void {
		expect(found.status, found.text).toBe(404);
		expect(found.status).toBe(missing.status);
		expect(found.body).toEqual(missing.body);
	}

	describe("GET /api/collections/:collectionId/sessions", () => {
		it("lists live and ended sessions, newest start first, with who joined and how many questions each showed", async () => {
			const collectionId = await newCollection();
			const kept = await storedQuestion(collectionId, { position: 0 });
			const removed = await storedQuestion(collectionId, { position: 1, deleted: true });
			const older = await endedSession(collectionId, minutes(0));
			await student(older, "Sam");
			await student(older, "Ola");
			await pin(older, collectionId, kept);
			await pin(older, collectionId, removed);
			const newer = await endedSession(collectionId, minutes(30));
			await student(newer);
			await pin(newer, collectionId, kept);
			const live = await liveSession(collectionId);

			const res = await as(ada, "get", historyPath(collectionId));

			expect(res.status, res.text).toBe(200);
			const body = sessionHistoryResponseSchema.parse(res.body);
			expect(body.nextCursor).toBeNull();
			expect(body.sessions.map((session) => session.id)).toEqual([live.id, newer, older]);
			const byId = new Map<string, SessionSummary>(body.sessions.map((session) => [session.id, session]));
			expect(byId.get(live.id ?? "")).toEqual({
				id: live.id,
				status: "live",
				startedAt: expect.any(String),
				endedAt: null,
				participantCount: 0,
				shownQuestionCount: 0,
			});
			expect(byId.get(newer)).toEqual({
				id: newer,
				status: "ended",
				startedAt: minutes(30).toISOString(),
				endedAt: minutes(31).toISOString(),
				participantCount: 1,
				shownQuestionCount: 1,
			});
			// A question deleted since is still one the session showed.
			expect(byId.get(older)).toEqual({
				id: older,
				status: "ended",
				startedAt: minutes(0).toISOString(),
				endedAt: minutes(1).toISOString(),
				participantCount: 2,
				shownQuestionCount: 2,
			});
			expect(Object.keys(res.body.sessions[0]).sort()).toEqual(
				["endedAt", "id", "participantCount", "shownQuestionCount", "startedAt", "status"],
			);
		});

		it("counts a live session's students and the questions it has shown so far", async () => {
			const collectionId = await newCollection();
			const first = await mcqQuestion(collectionId, "First?");
			await mcqQuestion(collectionId, "Second?");
			const live = await liveSession(collectionId);
			await student(live.id);
			await student(live.id, "Ola");
			await student(live.id, "Kim");
			expect((await as(ada, "put", `/api/sessions/${live.id}/current-question`, { questionId: first })).status).toBe(200);

			const res = await as(ada, "get", historyPath(collectionId));

			expect(res.status, res.text).toBe(200);
			expect(res.body.sessions).toEqual([
				expect.objectContaining({ id: live.id, status: "live", endedAt: null, participantCount: 3, shownQuestionCount: 1 }),
			]);
		});

		it("gives an empty list and no next page for a collection that has had no session", async () => {
			const collectionId = await newCollection();

			const res = await as(ada, "get", historyPath(collectionId));

			expect(res.status, res.text).toBe(200);
			expect(res.body).toEqual({ sessions: [], nextCursor: null });
		});

		it("leaves out the sessions of other collections", async () => {
			const collectionId = await newCollection();
			const otherId = await newCollection();
			const mine = await endedSession(collectionId, minutes(0));
			await endedSession(otherId, minutes(5));

			const res = await as(ada, "get", historyPath(collectionId));

			expect(res.status, res.text).toBe(200);
			expect(res.body.sessions.map((session: SessionSummary) => session.id)).toEqual([mine]);
		});

		it("pages through every session exactly once, 20 a page, with the last page's next cursor null", async () => {
			const collectionId = await newCollection();
			const created: string[] = [];
			// Pairs share a start, so the order inside a page boundary has to come from the id.
			for (let index = 0; index < 45; index += 1) {
				created.push(await endedSession(collectionId, minutes(Math.floor(index / 2))));
			}

			const first = await as(ada, "get", historyPath(collectionId));
			expect(first.status, first.text).toBe(200);
			const firstPage = sessionHistoryResponseSchema.parse(first.body);
			expect(firstPage.sessions).toHaveLength(SESSION_HISTORY_PAGE_SIZE);
			expect(firstPage.nextCursor).toEqual(expect.any(String));

			const second = await as(ada, "get", historyPath(collectionId, `?cursor=${encodeURIComponent(firstPage.nextCursor ?? "")}`));
			expect(second.status, second.text).toBe(200);
			const secondPage = sessionHistoryResponseSchema.parse(second.body);
			expect(secondPage.sessions).toHaveLength(SESSION_HISTORY_PAGE_SIZE);
			expect(secondPage.nextCursor).toEqual(expect.any(String));

			const third = await as(ada, "get", historyPath(collectionId, `?cursor=${encodeURIComponent(secondPage.nextCursor ?? "")}`));
			expect(third.status, third.text).toBe(200);
			const thirdPage = sessionHistoryResponseSchema.parse(third.body);
			expect(thirdPage.sessions).toHaveLength(5);
			expect(thirdPage.nextCursor).toBeNull();

			const all = [...firstPage.sessions, ...secondPage.sessions, ...thirdPage.sessions];
			expect(all.map((session) => session.id).sort()).toEqual([...created].sort());
			const starts = all.map((session) => Date.parse(session.startedAt));
			expect(starts).toEqual([...starts].sort((left, right) => right - left));
		});

		it("gives the same order for sessions that started at the same instant on every read", async () => {
			const collectionId = await newCollection();
			for (let index = 0; index < 5; index += 1) {
				await endedSession(collectionId, minutes(7));
			}

			const first = await as(ada, "get", historyPath(collectionId));
			const second = await as(ada, "get", historyPath(collectionId));

			expect(first.status, first.text).toBe(200);
			expect(first.body.sessions).toHaveLength(5);
			expect(second.body).toEqual(first.body);
		});

		it("has no next page when the sessions fill exactly one", async () => {
			const collectionId = await newCollection();
			for (let index = 0; index < SESSION_HISTORY_PAGE_SIZE; index += 1) {
				await endedSession(collectionId, minutes(index));
			}

			const res = await as(ada, "get", historyPath(collectionId));

			expect(res.status, res.text).toBe(200);
			expect(res.body.sessions).toHaveLength(SESSION_HISTORY_PAGE_SIZE);
			expect(res.body.nextCursor).toBeNull();
		});

		it("does not repeat or skip a session when a newer one starts between two pages", async () => {
			const collectionId = await newCollection();
			const created: string[] = [];
			for (let index = 0; index < 25; index += 1) {
				created.push(await endedSession(collectionId, minutes(index)));
			}
			const first = sessionHistoryResponseSchema.parse((await as(ada, "get", historyPath(collectionId))).body);
			await endedSession(collectionId, minutes(500));

			const second = await as(ada, "get", historyPath(collectionId, `?cursor=${encodeURIComponent(first.nextCursor ?? "")}`));

			expect(second.status, second.text).toBe(200);
			const seen = [...first.sessions, ...sessionHistoryResponseSchema.parse(second.body).sessions].map((session) => session.id);
			expect(seen.sort()).toEqual([...created].sort());
		});

		it.each([
			["a cursor that is not one the API gave", "?cursor=not-a-cursor"],
			["a cursor of the wrong shape", "?cursor=%00%00%00"],
			["an empty cursor", "?cursor="],
			["a cursor that is too long", `?cursor=${"a".repeat(201)}`],
		])("answers 400 with the cursor sentence to %s", async (_name, query) => {
			const collectionId = await newCollection();
			await endedSession(collectionId, minutes(0));

			const res = await as(ada, "get", historyPath(collectionId, query));

			expect(res.status, res.text).toBe(400);
			expect(res.body).toEqual({ error: INVALID_SESSION_HISTORY_CURSOR });
		});

		it("answers 400 to a cursor cut short, which the API never gave", async () => {
			const collectionId = await newCollection();
			for (let index = 0; index < 21; index += 1) {
				await endedSession(collectionId, minutes(index));
			}
			const first = await as(ada, "get", historyPath(collectionId));
			expect(first.status, first.text).toBe(200);
			const cursor: string = first.body.nextCursor;
			expect(cursor).toEqual(expect.any(String));

			const res = await as(ada, "get", historyPath(collectionId, `?cursor=${encodeURIComponent(cursor.slice(0, Math.floor(cursor.length / 2)))}`));

			expect(res.status, res.text).toBe(400);
			expect(res.body).toEqual({ error: INVALID_SESSION_HISTORY_CURSOR });
		});

		it.each([["a page number", "?page=2"], ["a limit", "?limit=5"], ["a cursor and another parameter", "?cursor=abc&limit=5"]])(
			"answers 400 to %s, as only a cursor is taken",
			async (_name, query) => {
				const collectionId = await newCollection();
				await endedSession(collectionId, minutes(0));

				const res = await as(ada, "get", historyPath(collectionId, query));

				expect(res.status, res.text).toBe(400);
				expect(res.body).toEqual({ error: expect.any(String) });
			},
		);

		it("answers 404 to a malformed or unknown collection id, with the same body", async () => {
			const malformed = await as(ada, "get", historyPath("not-a-uuid"));
			const unknown = await as(ada, "get", historyPath(randomUUID()));

			expect(malformed.status, malformed.text).toBe(404);
			expectNotFound(malformed, unknown);
		});

		it("answers 404 to another instructor's collection, as to one that does not exist, changing nothing", async () => {
			const collectionId = await newCollection();
			await endedSession(collectionId, minutes(0));
			const before = await tables(collectionId);
			const adas = await as(ada, "get", historyPath(collectionId));
			expect(adas.status).toBe(200);

			const found = await as(bob, "get", historyPath(collectionId));
			const missing = await as(bob, "get", historyPath(randomUUID()));

			expectNotFound(found, missing);
			expect(await tables(collectionId)).toEqual(before);
			expect((await as(ada, "get", historyPath(collectionId))).body).toEqual(adas.body);
		});

		it("answers 404 to another instructor's collection even with a bad cursor, so a cursor tells nothing", async () => {
			const collectionId = await newCollection();
			expect((await as(ada, "get", historyPath(collectionId, "?cursor=junk"))).status).toBe(400);

			const found = await as(bob, "get", historyPath(collectionId, "?cursor=junk"));
			const missing = await as(bob, "get", historyPath(randomUUID(), "?cursor=junk"));

			expectNotFound(found, missing);
		});

		it("answers 401 to someone who has not signed in", async () => {
			const collectionId = await newCollection();

			const res = await request(app).get(historyPath(collectionId));

			expect(res.status).toBe(401);
		});
	});

	describe("GET /api/sessions/:sessionId/questions", () => {
		it("lists each question the session pinned as it showed it, not as it has been edited since", async () => {
			const collectionId = await newCollection();
			const questionId = await mcqQuestion(collectionId, "Which is a vector?");
			const session = await liveSession(collectionId);
			expect((await as(ada, "put", `/api/sessions/${session.id}/current-question`, { questionId })).status).toBe(200);
			expect((await as(ada, "put", `/api/sessions/${session.id}/current-question`, { questionId: null })).status).toBe(200);
			expect((await as(ada, "post", `/api/sessions/${session.id}/end`, {})).status).toBe(200);
			const shown = questionResultsResponseSchema.parse((await as(ada, "get", `${pinsPath(session.id)}/${questionId}/results`)).body).question;
			await postgres.db
				.update(questions)
				.set({ prompt: "Which is a scalar?", content: { allowMultiple: false, options: [{ id: randomUUID(), text: "Edited", correct: true }] }, updatedAt: touchUpdatedAt(questions) })
				.where(eq(questions.id, questionId));

			const res = await as(ada, "get", pinsPath(session.id));

			expect(res.status, res.text).toBe(200);
			const body = sessionQuestionsResponseSchema.parse(res.body);
			expect(body.questions).toHaveLength(1);
			expect(body.questions[0]).toEqual({
				question: expect.objectContaining({ id: questionId, collectionId, type: MCQ_TYPE, prompt: "Which is a vector?", content: shown.content }),
				unreadable: false,
				deleted: false,
				responseCount: 0,
				shownOrder: 1,
				positionWhenShown: 0,
			});
			expect(JSON.stringify(res.body)).not.toContain("Edited");
		});

		it("lists a live session's questions too, and only those it has pinned", async () => {
			const collectionId = await newCollection();
			const shown = await mcqQuestion(collectionId, "Shown?");
			await mcqQuestion(collectionId, "Not yet shown?");
			const session = await liveSession(collectionId);
			expect((await as(ada, "put", `/api/sessions/${session.id}/current-question`, { questionId: shown })).status).toBe(200);

			const res = await as(ada, "get", pinsPath(session.id));

			expect(res.status, res.text).toBe(200);
			expect(res.body.questions.map((entry: { question: { id: string } }) => entry.question.id)).toEqual([shown]);
		});

		it("gives an empty list for a session that showed nothing", async () => {
			const collectionId = await newCollection();
			await mcqQuestion(collectionId, "Never shown?");
			const session = await liveSession(collectionId);

			const res = await as(ada, "get", pinsPath(session.id));

			expect(res.status, res.text).toBe(200);
			expect(res.body).toEqual({ questions: [] });
		});

		it("counts, for each question, the students of this session alone who answered it", async () => {
			const collectionId = await newCollection();
			const first = await storedQuestion(collectionId, { position: 0 });
			const second = await storedQuestion(collectionId, { position: 1 });
			const third = await storedQuestion(collectionId, { position: 2 });
			const past = await endedSession(collectionId, minutes(0));
			const sam = await student(past);
			const ola = await student(past, "Ola");
			const firstVersion = await pin(past, collectionId, first);
			const secondVersion = await pin(past, collectionId, second);
			await pin(past, collectionId, third);
			await answer(past, collectionId, sam, first, firstVersion);
			await answer(past, collectionId, ola, first, firstVersion);
			await answer(past, collectionId, sam, second, secondVersion);
			// Another session of the same collection that answered the same questions more.
			const later = await endedSession(collectionId, minutes(60));
			const kim = await student(later, "Kim");
			const laterVersion = await pin(later, collectionId, first);
			await answer(later, collectionId, kim, first, laterVersion);

			const pastRes = await as(ada, "get", pinsPath(past));
			const laterRes = await as(ada, "get", pinsPath(later));

			expect(pastRes.status, pastRes.text).toBe(200);
			expect(
				pastRes.body.questions.map((entry: { question: { id: string }; responseCount: number }) => [entry.question.id, entry.responseCount]),
			).toEqual([[first, 2], [second, 1], [third, 0]]);
			expect(laterRes.body.questions.map((entry: { question: { id: string }; responseCount: number }) => [entry.question.id, entry.responseCount])).toEqual([
				[first, 1],
			]);
		});

		it("lists questions in the order the session first showed them, deleted ones in their place, with where each stood then", async () => {
			const collectionId = await newCollection();
			const session = await endedSession(collectionId, minutes(0));
			const second = await storedQuestion(collectionId, { position: 2 });
			const hiddenAtTwo = await storedQuestion(collectionId, { position: 2, deleted: true });
			const first = await storedQuestion(collectionId, { position: 1 });
			const hiddenAtOne = await storedQuestion(collectionId, { position: 1, deleted: true });
			const hiddenEarlier = await storedQuestion(collectionId, { position: 0, deleted: true });
			const hiddenAlso = await storedQuestion(collectionId, { position: 2, deleted: true });
			const shownInOrder = [hiddenAtTwo, second, hiddenAlso, hiddenEarlier, hiddenAtOne, first];
			for (const id of shownInOrder) {
				await pin(session, collectionId, id);
			}

			const res = await as(ada, "get", pinsPath(session));

			expect(res.status, res.text).toBe(200);
			const body = sessionQuestionsResponseSchema.parse(res.body);
			expect(body.questions.map((entry) => [entry.question.id, entry.shownOrder, entry.positionWhenShown])).toEqual([
				[hiddenAtTwo, 1, 2],
				[second, 2, 2],
				[hiddenAlso, 3, 2],
				[hiddenEarlier, 4, 0],
				[hiddenAtOne, 5, 1],
				[first, 6, 1],
			]);
		});

		it("lists a question deleted since with deleted true, as it showed, and its results route still answers", async () => {
			const collectionId = await newCollection();
			const doomed = await mcqQuestion(collectionId, "Deleted later?");
			const staying = await mcqQuestion(collectionId, "Staying?");
			const session = await liveSession(collectionId);
			const sam = await student(session.id);
			for (const questionId of [doomed, staying]) {
				expect((await as(ada, "put", `/api/sessions/${session.id}/current-question`, { questionId })).status).toBe(200);
			}
			const [{ versionId }] = await postgres.db
				.select({ versionId: sessionQuestions.questionVersionId })
				.from(sessionQuestions)
				.where(eq(sessionQuestions.questionId, doomed));
			await answer(session.id, collectionId, sam, doomed, versionId);
			expect((await as(ada, "post", `/api/sessions/${session.id}/end`, {})).status).toBe(200);
			const deleted = await as(ada, "delete", `/api/collections/${collectionId}/questions/${doomed}`);
			expect(deleted.status, deleted.text).toBe(204);

			const res = await as(ada, "get", pinsPath(session.id));
			const results = await as(ada, "get", `${pinsPath(session.id)}/${doomed}/results`);

			expect(res.status, res.text).toBe(200);
			const body = sessionQuestionsResponseSchema.parse(res.body);
			// Shown first, so still listed first, though deleting it moved the other up a place.
			expect(body.questions.map((entry) => [entry.question.id, entry.deleted, entry.responseCount, entry.shownOrder, entry.positionWhenShown])).toEqual([
				[doomed, true, 1, 1, 0],
				[staying, false, 0, 2, 1],
			]);
			expect(body.questions.find((entry) => entry.question.id === doomed)?.question.prompt).toBe("Deleted later?");
			expect(results.status, results.text).toBe(200);
			expect(questionResultsResponseSchema.parse(results.body).results.questionId).toBe(doomed);
		});

		it("lists a question of a type no plugin provides, and one that needs a newer plugin, without failing the list", async () => {
			const collectionId = await newCollection();
			const session = await endedSession(collectionId, minutes(0));
			const readable = await storedQuestion(collectionId, { position: 0, prompt: "Readable?" });
			const gone = await storedQuestion(collectionId, { position: 1, type: REMOVED_TYPE, prompt: "Gone?", content: { anything: "as stored" } });
			const newerContent = { accepted: [{ words: "hunter2" }] };
			const newer = await storedQuestion(collectionId, { position: 2, type: SHORT_TYPE, prompt: "Newer?", content: newerContent, contentVersion: 3 });
			for (const id of [readable, gone, newer]) {
				await pin(session, collectionId, id);
			}

			const res = await as(ada, "get", pinsPath(session));

			expect(res.status, res.text).toBe(200);
			const { questions: listed } = sessionQuestionsResponseSchema.parse(res.body);
			expect(listed.map((entry) => entry.question.id)).toEqual([readable, gone, newer]);
			expect(listed[0].question).not.toHaveProperty("needsNewerPlugin");
			expect(listed[1].question).toMatchObject({ type: REMOVED_TYPE, content: { anything: "as stored" } });
			expect(listed[1].question).not.toHaveProperty("needsNewerPlugin");
			expect(listed[2].question).toMatchObject({ type: SHORT_TYPE, content: newerContent, needsNewerPlugin: true });
		});

		const open = async (sessionId: string, questionId: string | null) => {
			const opened = await as(ada, "put", `/api/sessions/${sessionId}/current-question`, { questionId });
			expect(opened.status, opened.text).toBe(200);
		};
		const order = (body: unknown) =>
			sessionQuestionsResponseSchema.parse(body).questions.map((entry) => [entry.question.id, entry.shownOrder, entry.positionWhenShown]);

		it("records the order the current-question route showed the questions in, and where each stood then", async () => {
			const collectionId = await newCollection();
			const one = await mcqQuestion(collectionId, "One?");
			const two = await mcqQuestion(collectionId, "Two?");
			const three = await mcqQuestion(collectionId, "Three?");
			const session = await liveSession(collectionId);
			await open(session.id, three);
			await open(session.id, one);
			await open(session.id, two);

			const res = await as(ada, "get", pinsPath(session.id));

			expect(res.status, res.text).toBe(200);
			expect(order(res.body)).toEqual([
				[three, 1, 2],
				[one, 2, 0],
				[two, 3, 1],
			]);
		});

		it("keeps a question's first order and place when it is reopened, after an edit that moves its pin and a reorder", async () => {
			const collectionId = await newCollection();
			const one = await mcqQuestion(collectionId, "One?");
			const two = await mcqQuestion(collectionId, "Two?");
			const session = await liveSession(collectionId);
			await open(session.id, one);
			await open(session.id, two);
			await open(session.id, one);
			await open(session.id, null);
			const pinnedVersion = async () =>
				(await postgres.db.select({ id: sessionQuestions.questionVersionId }).from(sessionQuestions).where(eq(sessionQuestions.questionId, one)))[0].id;
			const firstVersion = await pinnedVersion();
			const edited = await as(ada, "put", `/api/collections/${collectionId}/questions/${one}`, mcqInput("One, edited?"));
			expect(edited.status, edited.text).toBe(200);
			const reordered = await as(ada, "put", `/api/collections/${collectionId}/questions/order`, { questionIds: [two, one] });
			expect(reordered.status, reordered.text).toBe(200);
			await open(session.id, one);
			expect(await pinnedVersion()).not.toBe(firstVersion);

			const res = await as(ada, "get", pinsPath(session.id));

			expect(res.status, res.text).toBe(200);
			expect(order(res.body)).toEqual([
				[one, 1, 0],
				[two, 2, 1],
			]);
			expect(sessionQuestionsResponseSchema.parse(res.body).questions[0].question.prompt).toBe("One, edited?");
		});

		it("changes neither order nor place when the collection is later reordered, edited or has an earlier question deleted", async () => {
			const collectionId = await newCollection();
			const one = await mcqQuestion(collectionId, "One?");
			const two = await mcqQuestion(collectionId, "Two?");
			const three = await mcqQuestion(collectionId, "Three?");
			const session = await liveSession(collectionId);
			await open(session.id, two);
			await open(session.id, one);
			await open(session.id, three);
			expect((await as(ada, "post", `/api/sessions/${session.id}/end`, {})).status).toBe(200);
			const before = await as(ada, "get", pinsPath(session.id));
			expect(order(before.body)).toEqual([
				[two, 1, 1],
				[one, 2, 0],
				[three, 3, 2],
			]);

			const reordered = await as(ada, "put", `/api/collections/${collectionId}/questions/order`, { questionIds: [three, two, one] });
			expect(reordered.status, reordered.text).toBe(200);
			const edited = await as(ada, "put", `/api/collections/${collectionId}/questions/${two}`, mcqInput("Two, edited?"));
			expect(edited.status, edited.text).toBe(200);
			const deleted = await as(ada, "delete", `/api/collections/${collectionId}/questions/${three}`);
			expect(deleted.status, deleted.text).toBe(204);

			const res = await as(ada, "get", pinsPath(session.id));

			expect(res.status, res.text).toBe(200);
			expect(order(res.body)).toEqual(order(before.body));
			expect(sessionQuestionsResponseSchema.parse(res.body).questions.map((entry) => entry.deleted)).toEqual([false, false, true]);
		});

		it("lists pins stored before the order was, by question id, from 1, as standing first in the collection", async () => {
			const collectionId = await newCollection();
			const session = await endedSession(collectionId, minutes(0));
			const ids: string[] = [];
			for (const position of [0, 1, 2]) {
				const questionId = await storedQuestion(collectionId, { position });
				await pin(session, collectionId, questionId);
				ids.push(questionId);
			}
			// As the migration leaves a pin that was stored without them.
			await postgres.db.update(sessionQuestions).set({ shownSequence: 0, positionWhenShown: 0 }).where(eq(sessionQuestions.sessionId, session));

			const res = await as(ada, "get", pinsPath(session));

			expect(res.status, res.text).toBe(200);
			expect(order(res.body)).toEqual([...ids].sort().map((id, index) => [id, index + 1, 0]));
		});

		it("lists a version whose content its plugin now refuses as unreadable, with no content, beside a readable one", async () => {
			const collectionId = await newCollection();
			const session = await endedSession(collectionId, minutes(0));
			const readable = await storedQuestion(collectionId, { position: 0, prompt: "Readable?" });
			const refused = await storedQuestion(collectionId, { position: 1, prompt: "Refused?" });
			await pin(session, collectionId, readable);
			// One option, which the plugin refuses, written straight to a version of its own.
			const refusedOption = "the-refused-option-5521";
			const [{ id: versionId }] = await postgres.db
				.insert(questionVersions)
				.values({
					questionId: refused,
					collectionId,
					number: 1,
					type: MCQ_TYPE,
					prompt: "Refused?",
					content: { allowMultiple: false, options: [{ id: randomUUID(), text: refusedOption, correct: true }] },
					contentVersion: 1,
					explanation: "",
				})
				.returning({ id: questionVersions.id });
			await postgres.db
				.insert(sessionQuestions)
				.values({ sessionId: session, collectionId, questionId: refused, questionVersionId: versionId, shownSequence: 2, positionWhenShown: 1 });

			const res = await as(ada, "get", pinsPath(session));

			expect(res.status, res.text).toBe(200);
			const { questions: listed } = sessionQuestionsResponseSchema.parse(res.body);
			expect(listed.map((entry) => [entry.question.id, entry.unreadable])).toEqual([
				[readable, false],
				[refused, true],
			]);
			expect(listed[0].question.content).not.toBeNull();
			expect(listed[1].question).toMatchObject({ id: refused, collectionId, type: MCQ_TYPE, prompt: "Refused?", content: null });
			expect(listed[1]).toMatchObject({ deleted: false, responseCount: 0, shownOrder: 2, positionWhenShown: 1 });
			expect(res.text).not.toContain(refusedOption);
		});

		it("gives each question's hasResponses and inUse as its results route does", async () => {
			const collectionId = await newCollection();
			const answered = await mcqQuestion(collectionId, "Answered?");
			const onScreen = await mcqQuestion(collectionId, "On screen?");
			const session = await liveSession(collectionId);
			const sam = await student(session.id);
			await open(session.id, answered);
			const [{ versionId }] = await postgres.db
				.select({ versionId: sessionQuestions.questionVersionId })
				.from(sessionQuestions)
				.where(eq(sessionQuestions.questionId, answered));
			await answer(session.id, collectionId, sam, answered, versionId);
			await open(session.id, onScreen);

			const res = await as(ada, "get", pinsPath(session.id));

			expect(res.status, res.text).toBe(200);
			const { questions: listed } = sessionQuestionsResponseSchema.parse(res.body);
			expect(listed.map((entry) => [entry.question.id, entry.question.hasResponses, entry.question.inUse])).toEqual([
				[answered, true, false],
				[onScreen, false, true],
			]);
			for (const entry of listed) {
				const results = await as(ada, "get", `${pinsPath(session.id)}/${entry.question.id}/results`);
				expect(results.status, results.text).toBe(200);
				const shown = questionResultsResponseSchema.parse(results.body).question;
				expect([entry.question.hasResponses, entry.question.inUse]).toEqual([shown.hasResponses, shown.inUse]);
			}
		});

		it("gives no student name and no answer in either history body", async () => {
			const collectionId = await newCollection();
			const questionId = await storedQuestion(collectionId, { position: 0 });
			const session = await endedSession(collectionId, minutes(0));
			const sam = await student(session, STUDENT_NAME);
			const versionId = await pin(session, collectionId, questionId);
			await answer(session, collectionId, sam, questionId, versionId);

			const history = await as(ada, "get", historyPath(collectionId));
			const shown = await as(ada, "get", pinsPath(session));

			expect(history.status, history.text).toBe(200);
			expect(shown.status, shown.text).toBe(200);
			expect(shown.body.questions[0].responseCount).toBe(1);
			for (const text of [history.text, shown.text]) {
				expect(text).not.toContain(STUDENT_NAME);
				expect(text).not.toContain("Quillfeather");
				expect(text).not.toContain(STUDENT_ANSWER);
			}
		});

		it("answers 404 to a malformed or unknown session id, with the same body", async () => {
			const malformed = await as(ada, "get", pinsPath("not-a-uuid"));
			const unknown = await as(ada, "get", pinsPath(randomUUID()));

			expect(malformed.status, malformed.text).toBe(404);
			expectNotFound(malformed, unknown);
		});

		it("answers 404 to another instructor's session, as to one that does not exist, changing nothing", async () => {
			const collectionId = await newCollection();
			const questionId = await storedQuestion(collectionId, { position: 0 });
			const session = await endedSession(collectionId, minutes(0));
			await pin(session, collectionId, questionId);
			const before = await tables(collectionId);
			const adas = await as(ada, "get", pinsPath(session));
			expect(adas.status).toBe(200);

			const found = await as(bob, "get", pinsPath(session));
			const missing = await as(bob, "get", pinsPath(randomUUID()));

			expectNotFound(found, missing);
			expect(await tables(collectionId)).toEqual(before);
			expect((await as(ada, "get", pinsPath(session))).body).toEqual(adas.body);
		});

		it("answers 404 to another instructor reading the results of a question one of Ada's sessions showed, as to a missing one", async () => {
			const collectionId = await newCollection();
			const questionId = await storedQuestion(collectionId, { position: 0 });
			const session = await endedSession(collectionId, minutes(0));
			await pin(session, collectionId, questionId);

			const found = await as(bob, "get", `${pinsPath(session)}/${questionId}/results`);
			const missing = await as(bob, "get", `${pinsPath(randomUUID())}/${questionId}/results`);

			expectNotFound(found, missing);
		});

		it("answers 401 to someone who has not signed in", async () => {
			const collectionId = await newCollection();
			const session = await endedSession(collectionId, minutes(0));

			const res = await request(app).get(pinsPath(session));

			expect(res.status).toBe(401);
		});
	});

	describe("GET /api/sessions/:sessionId/questions/:questionId/results", () => {
		// Guards behaviour that may already hold: a question deleted since the
		// session is hidden, not removed, so its pinned version still tallies.
		it("answers 200 for a question deleted after the session", async () => {
			const collectionId = await newCollection();
			const questionId = await mcqQuestion(collectionId, "Deleted later?");
			const session = await liveSession(collectionId);
			expect((await as(ada, "put", `/api/sessions/${session.id}/current-question`, { questionId })).status).toBe(200);
			expect((await as(ada, "post", `/api/sessions/${session.id}/end`, {})).status).toBe(200);
			expect((await as(ada, "delete", `/api/collections/${collectionId}/questions/${questionId}`)).status).toBe(204);

			const res = await as(ada, "get", `${pinsPath(session.id)}/${questionId}/results`);

			expect(res.status, res.text).toBe(200);
			const body = questionResultsResponseSchema.parse(res.body);
			expect(body.results.questionId).toBe(questionId);
			expect(body.question.prompt).toBe("Deleted later?");
		});
	});
});
