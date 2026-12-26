import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request, { type Response } from "supertest";
import type { Express } from "express";
import { and, asc, eq, getTableColumns } from "drizzle-orm";
import {
	collectionResponseSchema,
	errorResponseSchema,
	participantSessionResponseSchema,
	type Session,
	sessionResponseSchema,
} from "@engageed/shared";
import { questions, questionVersions, sessionQuestions, sessions } from "@engageed/db";
import { createQuestionRegistry } from "@engageed/plugin-sdk";
import { SHORT_TYPE, shortPlugin } from "@engageed/plugin-sdk/testing";
import { mcqServerPlugin } from "@engageed/plugins";
import { QUESTION_NOT_FOUND, QUESTION_TYPE_CHANGED } from "../../../src/routes/questions";
import { SESSION_NOT_FOUND } from "../../../src/routes/sessions";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import type { FakeOidc } from "../../support/auth";
import { catalogColumns } from "../../support/catalog";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { PARTICIPANT_COOKIE_NAME, participantToken } from "../../support/participants";
import { pinHead } from "../../support/pins";
import { createPluginApp, type PluginApp } from "../../support/plugins";
import { mcqInput } from "../../support/questions";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F14 "freeze plugin contract v1", API slice, against a
// live Postgres: criteria A3 to A6, from ADR-015.
//
// The app is built as src/index.ts builds it, but with a registry of the
// multiple-choice plugin and the fake third-party plugin `shortPlugin`
// (`org.example.short`, from @engageed/plugin-sdk/testing), which no route
// or service names. Every service and router is given the registry (see
// tests/support/plugins.ts). A short answer question stores its accepted
// answers; a student types a line of text, which is right when it matches
// one, ignoring case and the spaces around it. Its content is at version 2;
// version 1 stored one accepted answer as `answer`.
//
// Only Postgres is needed: sign-in, the rate limiter and the results counter
// are in memory. Skipped when Postgres does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("plugin registry API acceptance (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but no usable Postgres answered");
	});
});

// The sentences of the contract (ADR-015), as @engageed/shared exports them
// as QUESTION_TYPE_UNAVAILABLE and PREVIEW_NOT_SUPPORTED, written out so the
// spec loads before they exist.
const QUESTION_TYPE_UNAVAILABLE = "This question's type isn't installed.";
const PREVIEW_NOT_SUPPORTED = "Answers to this question can't be previewed.";
// The 400 of a question whose type is not installed, as the envelope schema has it.
const UNKNOWN_QUESTION_TYPE = "Unknown question type.";

/** A type no installed plugin has, as a question stored by a plugin since removed would be. */
const UNINSTALLED_TYPE = "hologram";

function expectJsonError(res: Response, status: number, message?: string) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
	if (message !== undefined) {
		expect(res.body.error).toBe(message);
	}
}

/** A short answer question as an instructor sends it. */
function shortInput(prompt = "What is the capital of France?", answers: string[] = ["Paris"], extra: object = {}) {
	return { type: SHORT_TYPE, prompt, content: { answers }, ...extra };
}

describe.skipIf(!reachable)("plugin registry API acceptance against a live Postgres", () => {
	const registry = createQuestionRegistry([mcqServerPlugin, shortPlugin]);
	const logged: string[] = [];
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let built: PluginApp;
	let app: Express;
	let oidc: FakeOidc;
	let ada: SignedInInstructor;
	let bob: SignedInInstructor;

	const json = { "Content-Type": "application/json" };

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		built = createPluginApp({ postgres, registry, log: (message) => logged.push(message) });
		({ app, oidc } = built);
		ada = await signIn(app, oidc, "Ada");
		bob = await signIn(app, oidc, "Bob");
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	async function newCollection(who: SignedInInstructor, title = "Capitals") {
		const res = await request(app).post("/api/collections").set("Cookie", who.cookie).send({ title });
		expect(res.status, res.text).toBe(201);
		return collectionResponseSchema.parse(res.body).collection;
	}

	function questionsPath(collectionId: string, questionId?: string) {
		return questionId === undefined
			? `/api/collections/${collectionId}/questions`
			: `/api/collections/${collectionId}/questions/${questionId}`;
	}

	/** Creates a question through the route, expecting 201, and returns the body's question as sent. */
	async function created(who: SignedInInstructor, collectionId: string, body: object) {
		const res = await request(app).post(questionsPath(collectionId)).set("Cookie", who.cookie).send(body);
		expect(res.status, res.text).toBe(201);
		return res.body.question as { id: string; type: string; prompt: string; content: unknown; position: number };
	}

	async function startSession(who: SignedInInstructor, collectionId: string): Promise<Session> {
		const res = await request(app).post(`/api/collections/${collectionId}/sessions`).set("Cookie", who.cookie).send({});
		expect(res.status, res.text).toBe(201);
		return sessionResponseSchema.parse(res.body).session;
	}

	function setCurrent(who: SignedInInstructor, sessionId: string, questionId: string | null) {
		return request(app).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });
	}

	async function closeAndReveal(who: SignedInInstructor, sessionId: string, questionId: string) {
		const closed = await request(app)
			.post(`/api/sessions/${sessionId}/close-question`)
			.set("Cookie", who.cookie)
			.send({ questionId });
		expect(closed.status, closed.text).toBe(200);
		const revealed = await request(app)
			.put(`/api/sessions/${sessionId}/answer-revealed`)
			.set("Cookie", who.cookie)
			.send({ questionId, revealed: true });
		expect(revealed.status, revealed.text).toBe(200);
	}

	function results(who: SignedInInstructor, sessionId: string, questionId: string) {
		return request(app).get(`/api/sessions/${sessionId}/questions/${questionId}/results`).set("Cookie", who.cookie);
	}

	/** Joins the session as a student, returning the participant cookie to send. */
	async function joined(session: Pick<Session, "joinCode">, name = "Sam") {
		const res = await request(app).post("/api/participants").send({ joinCode: session.joinCode, displayName: name });
		expect(res.status, res.text).toBe(201);
		participantSessionResponseSchema.parse(res.body);
		const token = participantToken(res);
		expect(token).toBeDefined();
		return `${PARTICIPANT_COOKIE_NAME}=${token}`;
	}

	function currentQuestion(cookie: string) {
		return request(app).get("/api/participants/me/question").set("Cookie", cookie);
	}

	function answer(cookie: string, questionId: string, body: object) {
		return request(app).put("/api/participants/me/response").set("Cookie", cookie).send({ questionId, answer: body });
	}

	function preview(cookie: string, questionId: string, latex = "x+1") {
		return request(app).post("/api/participants/me/preview").set("Cookie", cookie).send({ questionId, latex });
	}

	/** The question's row in full, read through Drizzle, for proving a request changed nothing. */
	async function questionRow(questionId: string) {
		const [row] = await postgres.db.select(getTableColumns(questions)).from(questions).where(eq(questions.id, questionId));
		return row as (typeof questions.$inferSelect & Record<string, unknown>) | undefined;
	}

	/** The versions of the question the session pinned, read through Drizzle. */
	async function pinnedVersions(sessionId: string, questionId: string) {
		const rows = await postgres.db
			.select({ version: getTableColumns(questionVersions) })
			.from(sessionQuestions)
			.innerJoin(questionVersions, eq(questionVersions.id, sessionQuestions.questionVersionId))
			.where(and(eq(sessionQuestions.sessionId, sessionId), eq(sessionQuestions.questionId, questionId)));
		return rows.map(({ version }) => version as typeof questionVersions.$inferSelect & Record<string, unknown>);
	}

	/**
	 * Stores a question straight into Postgres through Drizzle, as a question
	 * stored by an older plugin, or by one since removed, would be. `contentVersion`
	 * goes into the `content_version` column the slice's migration adds.
	 */
	async function insertStored(
		collectionId: string,
		row: { type: string; prompt: string; content: unknown; position: number; contentVersion?: number },
	): Promise<string> {
		const values = { collectionId, ...row } as typeof questions.$inferInsert;
		const [inserted] = await postgres.db.insert(questions).values(values).returning({ id: questions.id });
		return inserted.id;
	}

	/**
	 * Puts a question on screen in a live session without the open route, as
	 * an open made before its plugin was removed would have left it: the
	 * session's current question, pinned to its head.
	 */
	async function putOnScreen(sessionId: string, questionId: string) {
		await postgres.db.update(sessions).set({ currentQuestionId: questionId }).where(eq(sessions.id, sessionId));
		await pinHead(postgres.db, sessionId, questionId);
	}

	describe("A3: a type core has never heard of works through the routes and services unchanged", () => {
		it("creates a short answer question, storing what its plugin makes of the content", async () => {
			const collection = await newCollection(ada);

			const question = await created(ada, collection.id, shortInput("What is the capital of France?", [" Paris ", "paris"]));

			expect(question).toMatchObject({
				type: SHORT_TYPE,
				prompt: "What is the capital of France?",
				position: 0,
				content: { answers: ["Paris", "paris"] },
			});
			const row = await questionRow(question.id);
			expect(row).toMatchObject({ type: SHORT_TYPE, content: { answers: ["Paris", "paris"] } });
		});

		it("refuses short answer content its plugin refuses, with the plugin's own sentence, storing nothing", async () => {
			const collection = await newCollection(ada);

			const res = await request(app).post(questionsPath(collection.id)).set("Cookie", ada.cookie).send(shortInput("Q", []));

			expectJsonError(res, 400, "A short answer question needs at least one accepted answer.");
			const stored = await postgres.db.select({ id: questions.id }).from(questions).where(eq(questions.collectionId, collection.id));
			expect(stored).toEqual([]);
		});

		it("lists and reads a short answer question beside a multiple-choice one", async () => {
			const collection = await newCollection(ada);
			const mcq = await created(ada, collection.id, mcqInput());
			const short = await created(ada, collection.id, shortInput());

			const listed = await request(app).get(questionsPath(collection.id)).set("Cookie", ada.cookie);
			expect(listed.status, listed.text).toBe(200);
			expect(listed.body.questions.map((question: { id: string; type: string }) => [question.id, question.type])).toEqual([
				[mcq.id, "io.github.m-messer.engageed.mcq"],
				[short.id, SHORT_TYPE],
			]);
			expect(listed.body.questions[1]).toMatchObject({ content: { answers: ["Paris"] } });

			const read = await request(app).get(questionsPath(collection.id, short.id)).set("Cookie", ada.cookie);
			expect(read.status, read.text).toBe(200);
			expect(read.body.question).toMatchObject({ id: short.id, type: SHORT_TYPE, content: { answers: ["Paris"] } });
		});

		it("replaces a short answer question, and refuses changing its type", async () => {
			const collection = await newCollection(ada);
			const short = await created(ada, collection.id, shortInput());

			const replaced = await request(app)
				.put(questionsPath(collection.id, short.id))
				.set("Cookie", ada.cookie)
				.send(shortInput("Name the capital of France.", ["Paris", "Lutetia"], { explanation: "It is on the Seine." }));
			expect(replaced.status, replaced.text).toBe(200);
			expect(replaced.body.question).toMatchObject({
				id: short.id,
				type: SHORT_TYPE,
				prompt: "Name the capital of France.",
				content: { answers: ["Paris", "Lutetia"] },
				explanation: "It is on the Seine.",
			});

			const before = await questionRow(short.id);
			const changed = await request(app).put(questionsPath(collection.id, short.id)).set("Cookie", ada.cookie).send(mcqInput());
			expectJsonError(changed, 400, QUESTION_TYPE_CHANGED);
			expect(await questionRow(short.id)).toEqual(before);
		});

		it("deletes a short answer question", async () => {
			const collection = await newCollection(ada);
			const short = await created(ada, collection.id, shortInput());

			const deleted = await request(app).delete(questionsPath(collection.id, short.id)).set("Cookie", ada.cookie).set(json);
			expect(deleted.status, deleted.text).toBe(204);

			const read = await request(app).get(questionsPath(collection.id, short.id)).set("Cookie", ada.cookie);
			expectJsonError(read, 404, QUESTION_NOT_FOUND);
			expect(await questionRow(short.id)).toBeUndefined();
		});

		it("opens a short answer question live, takes answers, tallies them and gives each student feedback", async () => {
			const collection = await newCollection(ada);
			const short = await created(ada, collection.id, shortInput("What is the capital of France?", ["Paris"]));
			const session = await startSession(ada, collection.id);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");

			const opened = await setCurrent(ada, session.id, short.id);
			expect(opened.status, opened.text).toBe(200);
			expect(sessionResponseSchema.parse(opened.body).session.currentQuestionId).toBe(short.id);

			const shown = await currentQuestion(sam);
			expect(shown.status, shown.text).toBe(200);
			expect(shown.body).toEqual({
				question: { id: short.id, type: SHORT_TYPE, prompt: "What is the capital of France?", content: {} },
				phase: "open",
				answer: null,
				feedback: null,
			});

			const samAnswer = await answer(sam, short.id, { type: SHORT_TYPE, text: " paris " });
			expect(samAnswer.status, samAnswer.text).toBe(200);
			expect(samAnswer.body.answer).toEqual({ type: SHORT_TYPE, text: "paris" });
			const kimAnswer = await answer(kim, short.id, { type: SHORT_TYPE, text: "Lyon" });
			expect(kimAnswer.status, kimAnswer.text).toBe(200);
			// A type without a checker part queues no check (ADR-013), and each answer is tallied.
			expect(built.evaluated).toEqual([]);
			expect(built.notified.filter((notice) => notice.questionId === short.id)).toHaveLength(2);

			const tally = await results(ada, session.id, short.id);
			expect(tally.status, tally.text).toBe(200);
			expect(tally.body.results).toMatchObject({
				sessionId: session.id,
				questionId: short.id,
				type: SHORT_TYPE,
				responseCount: 2,
			});
			expect(tally.body.results.answers).toEqual(
				expect.arrayContaining([
					{ text: "paris", count: 1 },
					{ text: "Lyon", count: 1 },
				]),
			);
			expect(tally.body.results.answers).toHaveLength(2);
			expect(tally.body.question).toMatchObject({ id: short.id, type: SHORT_TYPE, content: { answers: ["Paris"] } });

			await closeAndReveal(ada, session.id, short.id);
			const samFeedback = await currentQuestion(sam);
			expect(samFeedback.status, samFeedback.text).toBe(200);
			expect(samFeedback.body).toMatchObject({
				phase: "closed",
				answer: { type: SHORT_TYPE, text: "paris" },
				feedback: { type: SHORT_TYPE, verdict: "correct", acceptedAnswers: ["Paris"], explanation: "" },
			});
			const kimFeedback = await currentQuestion(kim);
			expect(kimFeedback.body.feedback).toMatchObject({ type: SHORT_TYPE, verdict: "incorrect", acceptedAnswers: ["Paris"] });
		});

		it("refuses an answer its plugin refuses, and an answer of another type, storing neither", async () => {
			const collection = await newCollection(ada);
			const short = await created(ada, collection.id, shortInput());
			const session = await startSession(ada, collection.id);
			const sam = await joined(session);
			expect((await setCurrent(ada, session.id, short.id)).status).toBe(200);

			const empty = await answer(sam, short.id, { type: SHORT_TYPE, text: "   " });
			expectJsonError(empty, 400, "Type an answer.");
			const otherType = await answer(sam, short.id, { type: "io.github.m-messer.engageed.mcq", optionIds: [randomUUID()] });
			expect(otherType.status, otherType.text).toBe(400);
			expectJsonError(otherType, 400);

			const shown = await currentQuestion(sam);
			expect(shown.status, shown.text).toBe(200);
			expect(shown.body.answer).toBeNull();
		});

		it("still takes multiple-choice answers in the same app", async () => {
			const collection = await newCollection(ada);
			const mcq = await created(ada, collection.id, mcqInput("Which is a vector?", 2));
			const session = await startSession(ada, collection.id);
			const sam = await joined(session);
			expect((await setCurrent(ada, session.id, mcq.id)).status).toBe(200);
			const options = (mcq.content as { options: { id: string }[] }).options;

			const sent = await answer(sam, mcq.id, { type: "io.github.m-messer.engageed.mcq", optionIds: [options[0].id] });

			expect(sent.status, sent.text).toBe(200);
			const tally = await results(ada, session.id, mcq.id);
			expect(tally.status, tally.text).toBe(200);
			expect(tally.body.results).toMatchObject({ type: "io.github.m-messer.engageed.mcq", responseCount: 1 });
		});

		it("gives instructor B the same 404 for A's short answer question as for one that does not exist, changing nothing", async () => {
			const collection = await newCollection(ada);
			const short = await created(ada, collection.id, shortInput());
			const before = await questionRow(short.id);
			const missing = randomUUID();

			const reads = [
				await request(app).get(questionsPath(collection.id, short.id)).set("Cookie", bob.cookie),
				await request(app).get(questionsPath(collection.id, missing)).set("Cookie", ada.cookie),
			];
			const replaces = [
				await request(app).put(questionsPath(collection.id, short.id)).set("Cookie", bob.cookie).send(shortInput("Bob's", ["Rome"])),
				await request(app).put(questionsPath(collection.id, missing)).set("Cookie", ada.cookie).send(shortInput("Ada's", ["Rome"])),
			];
			const deletes = [
				await request(app).delete(questionsPath(collection.id, short.id)).set("Cookie", bob.cookie).set(json),
				await request(app).delete(questionsPath(collection.id, missing)).set("Cookie", ada.cookie).set(json),
			];

			for (const [bobs, unknown] of [reads, replaces, deletes]) {
				expectJsonError(bobs, 404, QUESTION_NOT_FOUND);
				expect(bobs.status).toBe(unknown.status);
				expect(bobs.body).toEqual(unknown.body);
			}
			expect(await questionRow(short.id)).toEqual(before);
		});

		it("gives instructor B the same 404 for the results of A's short answer question as for a session that does not exist", async () => {
			const collection = await newCollection(ada);
			const short = await created(ada, collection.id, shortInput());
			const session = await startSession(ada, collection.id);
			expect((await setCurrent(ada, session.id, short.id)).status).toBe(200);

			const bobs = await results(bob, session.id, short.id);
			const unknown = await results(bob, randomUUID(), short.id);

			expectJsonError(bobs, 404, SESSION_NOT_FOUND);
			expect(bobs.body).toEqual(unknown.body);
		});
	});

	describe("A4: content versions", () => {
		it("adds content_version, an integer that is never null and defaults to 1, to questions and question_versions", async () => {
			const columns = await postgres.db
				.select({
					tableName: catalogColumns.tableName,
					dataType: catalogColumns.dataType,
					isNullable: catalogColumns.isNullable,
					columnDefault: catalogColumns.columnDefault,
				})
				.from(catalogColumns)
				.where(and(eq(catalogColumns.tableSchema, "public"), eq(catalogColumns.columnName, "content_version")))
				.orderBy(asc(catalogColumns.tableName));

			expect(columns).toEqual([
				{ tableName: "question_versions", dataType: "integer", isNullable: "NO", columnDefault: "1" },
				{ tableName: "questions", dataType: "integer", isNullable: "NO", columnDefault: "1" },
			]);
		});

		it("stores the plugin's content version on create and on replace", async () => {
			const collection = await newCollection(ada);
			const short = await created(ada, collection.id, shortInput());
			expect((await questionRow(short.id))?.contentVersion).toBe(2);

			// As if it had been stored at version 1, in version 1's shape, and read back since.
			await postgres.db
				.update(questions)
				.set({ content: { answer: "Paris" }, contentVersion: 1 } as Partial<typeof questions.$inferInsert>)
				.where(eq(questions.id, short.id));
			const replaced = await request(app)
				.put(questionsPath(collection.id, short.id))
				.set("Cookie", ada.cookie)
				.send(shortInput("Again", ["Paris"]));
			expect(replaced.status, replaced.text).toBe(200);
			expect((await questionRow(short.id))?.contentVersion).toBe(2);
		});

		it("copies the content version into the version a session pins", async () => {
			const collection = await newCollection(ada);
			const short = await created(ada, collection.id, shortInput());
			const session = await startSession(ada, collection.id);

			expect((await setCurrent(ada, session.id, short.id)).status).toBe(200);

			const pinned = await pinnedVersions(session.id, short.id);
			expect(pinned).toHaveLength(1);
			expect(pinned[0]).toMatchObject({ type: SHORT_TYPE, content: { answers: ["Paris"] }, contentVersion: 2 });
		});

		it("reads a question stored at an older content version upgraded, everywhere, and never rewrites its row", async () => {
			const collection = await newCollection(ada);
			const oldId = await insertStored(collection.id, {
				type: SHORT_TYPE,
				prompt: "What is the capital of Italy?",
				content: { answer: "Rome" },
				position: 0,
				contentVersion: 1,
			});
			const before = await questionRow(oldId);
			expect(before).toMatchObject({ content: { answer: "Rome" }, contentVersion: 1 });

			const listed = await request(app).get(questionsPath(collection.id)).set("Cookie", ada.cookie);
			expect(listed.status, listed.text).toBe(200);
			expect(listed.body.questions).toHaveLength(1);
			expect(listed.body.questions[0]).toMatchObject({ id: oldId, type: SHORT_TYPE, content: { answers: ["Rome"] } });
			const read = await request(app).get(questionsPath(collection.id, oldId)).set("Cookie", ada.cookie);
			expect(read.status, read.text).toBe(200);
			expect(read.body.question).toMatchObject({ id: oldId, content: { answers: ["Rome"] } });

			// Live: the pinned version keeps what was stored; reads of it are upgraded too.
			const session = await startSession(ada, collection.id);
			const sam = await joined(session);
			expect((await setCurrent(ada, session.id, oldId)).status).toBe(200);
			const pinned = await pinnedVersions(session.id, oldId);
			expect(pinned).toHaveLength(1);
			expect(pinned[0]).toMatchObject({ content: { answer: "Rome" }, contentVersion: 1 });

			const sent = await answer(sam, oldId, { type: SHORT_TYPE, text: "rome" });
			expect(sent.status, sent.text).toBe(200);
			const tally = await results(ada, session.id, oldId);
			expect(tally.status, tally.text).toBe(200);
			expect(tally.body.results).toMatchObject({ type: SHORT_TYPE, responseCount: 1, answers: [{ text: "rome", count: 1 }] });
			expect(tally.body.question).toMatchObject({ id: oldId, content: { answers: ["Rome"] } });
			await closeAndReveal(ada, session.id, oldId);
			const feedback = await currentQuestion(sam);
			expect(feedback.status, feedback.text).toBe(200);
			expect(feedback.body.feedback).toMatchObject({ type: SHORT_TYPE, verdict: "correct", acceptedAnswers: ["Rome"] });

			expect(await questionRow(oldId)).toEqual(before);
			expect(await pinnedVersions(session.id, oldId)).toEqual(pinned);
		});
	});

	describe("A5: a stored question whose type is not installed", () => {
		it("is listed and read with its stored content", async () => {
			const collection = await newCollection(ada);
			const mcq = await created(ada, collection.id, mcqInput());
			const futureId = await insertStored(collection.id, {
				type: UNINSTALLED_TYPE,
				prompt: "Rotate the hologram.",
				content: { beams: 3 },
				position: 1,
			});

			const listed = await request(app).get(questionsPath(collection.id)).set("Cookie", ada.cookie);
			expect(listed.status, listed.text).toBe(200);
			expect(listed.body.questions.map((question: { id: string }) => question.id)).toEqual([mcq.id, futureId]);
			expect(listed.body.questions[1]).toMatchObject({ type: UNINSTALLED_TYPE, prompt: "Rotate the hologram.", content: { beams: 3 } });

			const read = await request(app).get(questionsPath(collection.id, futureId)).set("Cookie", ada.cookie);
			expect(read.status, read.text).toBe(200);
			expect(read.body.question).toMatchObject({ id: futureId, type: UNINSTALLED_TYPE, content: { beams: 3 } });
		});

		it("is not instructor B's to read: the same 404 as a question that does not exist", async () => {
			const collection = await newCollection(ada);
			const futureId = await insertStored(collection.id, { type: UNINSTALLED_TYPE, prompt: "P", content: {}, position: 0 });

			const bobs = await request(app).get(questionsPath(collection.id, futureId)).set("Cookie", bob.cookie);
			const unknown = await request(app).get(questionsPath(collection.id, randomUUID())).set("Cookie", ada.cookie);

			expectJsonError(bobs, 404, QUESTION_NOT_FOUND);
			expect(bobs.body).toEqual(unknown.body);
		});

		it("can be reordered and deleted", async () => {
			const collection = await newCollection(ada);
			const mcq = await created(ada, collection.id, mcqInput());
			const futureId = await insertStored(collection.id, { type: UNINSTALLED_TYPE, prompt: "P", content: {}, position: 1 });

			const reordered = await request(app)
				.put(`${questionsPath(collection.id)}/order`)
				.set("Cookie", ada.cookie)
				.send({ questionIds: [futureId, mcq.id] });
			expect(reordered.status, reordered.text).toBe(200);
			expect(reordered.body.questions.map((question: { id: string }) => question.id)).toEqual([futureId, mcq.id]);

			const deleted = await request(app).delete(questionsPath(collection.id, futureId)).set("Cookie", ada.cookie).set(json);
			expect(deleted.status, deleted.text).toBe(204);
			expect(await questionRow(futureId)).toBeUndefined();
		});

		it("refuses a replace that sends its type with 400 Unknown question type, changing nothing", async () => {
			const collection = await newCollection(ada);
			const futureId = await insertStored(collection.id, { type: UNINSTALLED_TYPE, prompt: "P", content: { beams: 3 }, position: 0 });
			const before = await questionRow(futureId);

			const res = await request(app)
				.put(questionsPath(collection.id, futureId))
				.set("Cookie", ada.cookie)
				.send({ type: UNINSTALLED_TYPE, prompt: "Changed", content: { beams: 4 } });

			expectJsonError(res, 400, UNKNOWN_QUESTION_TYPE);
			expect(await questionRow(futureId)).toEqual(before);
		});

		it("refuses a create that sends it with 400 Unknown question type", async () => {
			const collection = await newCollection(ada);

			const res = await request(app)
				.post(questionsPath(collection.id))
				.set("Cookie", ada.cookie)
				.send({ type: UNINSTALLED_TYPE, prompt: "New", content: {} });

			expectJsonError(res, 400, UNKNOWN_QUESTION_TYPE);
		});

		it("cannot be opened live: 409 QUESTION_TYPE_UNAVAILABLE, and nothing goes on screen or is pinned", async () => {
			const collection = await newCollection(ada);
			await created(ada, collection.id, mcqInput());
			const futureId = await insertStored(collection.id, { type: UNINSTALLED_TYPE, prompt: "P", content: {}, position: 1 });
			const session = await startSession(ada, collection.id);

			const res = await setCurrent(ada, session.id, futureId);

			expectJsonError(res, 409, QUESTION_TYPE_UNAVAILABLE);
			const [row] = await postgres.db
				.select({ currentQuestionId: sessions.currentQuestionId })
				.from(sessions)
				.where(eq(sessions.id, session.id));
			expect(row.currentQuestionId).toBeNull();
			expect(await pinnedVersions(session.id, futureId)).toEqual([]);
		});

		it("answers 409 QUESTION_TYPE_UNAVAILABLE on the student's question, the preview and the results while it is on screen", async () => {
			const collection = await newCollection(ada);
			await created(ada, collection.id, mcqInput());
			const futureId = await insertStored(collection.id, { type: UNINSTALLED_TYPE, prompt: "P", content: {}, position: 1 });
			const session = await startSession(ada, collection.id);
			const sam = await joined(session);
			await putOnScreen(session.id, futureId);
			logged.length = 0;

			expectJsonError(await currentQuestion(sam), 409, QUESTION_TYPE_UNAVAILABLE);
			expectJsonError(await preview(sam, futureId), 409, QUESTION_TYPE_UNAVAILABLE);
			expectJsonError(await results(ada, session.id, futureId), 409, QUESTION_TYPE_UNAVAILABLE);

			// An answer to it is refused as well, never with a 500.
			const sent = await answer(sam, futureId, { type: UNINSTALLED_TYPE, beam: 1 });
			expect([400, 409], `body ${sent.text}`).toContain(sent.status);
			expectJsonError(sent, sent.status);
			// Nothing above was an unexpected failure.
			expect(logged.join("\n")).not.toMatch(/TypeError|StoredQuestionInvalidError/);
		});
	});

	describe("A6: previewing a type with no checker", () => {
		it("answers 400 PREVIEW_NOT_SUPPORTED for a short answer question on screen", async () => {
			const collection = await newCollection(ada);
			const short = await created(ada, collection.id, shortInput());
			const session = await startSession(ada, collection.id);
			const sam = await joined(session);
			expect((await setCurrent(ada, session.id, short.id)).status).toBe(200);

			expectJsonError(await preview(sam, short.id), 400, PREVIEW_NOT_SUPPORTED);
		});
	});
});
