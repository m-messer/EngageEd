import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Express } from "express";
import request, { type Response } from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeChecker } from "@engageed/checkers/testing";
import { questions, questionVersions, responses, sessionQuestions, sessions } from "@engageed/db";
import { createServerRegistry } from "@engageed/plugin-sdk/server";
import { SHORT_CHECKED_TYPE, SHORT_TYPE, shortCheckedPlugin, shortPlugin } from "@engageed/plugin-sdk/testing";
import { mcqServerPlugin } from "@engageed/plugins";
import { QUESTION_NEEDS_NEWER_PLUGIN, questionListResponseSchema, type Session, sessionResponseSchema } from "@engageed/shared";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { participantToken, PARTICIPANT_COOKIE_NAME } from "../../support/participants";
import { pinHead } from "../../support/pins";
import { createPluginApp } from "../../support/plugins";
import { mcqInput } from "../../support/questions";
import { createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../support/services";

// F15, slice servers (ADR-016): a question stored at a newer content version
// than this replica's plugin reads. That happens for a moment while replicas
// differ after an upgrade, and lastingly when a plugin is removed and an
// older version installed. Its instructor reads it as they read one whose type
// is not installed: with its content as stored, and marked, so the rest of the
// collection stays within reach. Every route that has to understand the
// content answers 409 with a sentence of our own; content that is corrupt is
// still a 500. The short answer plugin reads up to version 2.
//
// Only Postgres is needed; skipped when it does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

const NEWER_CONTENT = { accepted: [{ words: "hunter2" }] };

/** The checked short answer plugin, with a checker that can read "Paris" and nothing else. */
const checkedPlugin = {
	...shortCheckedPlugin,
	checked: {
		...shortCheckedPlugin.checked,
		createChecker: () => createFakeChecker<Record<never, never>>({ mode: "answer", results: { Paris: { correct: true } } }),
	},
} as typeof shortCheckedPlugin;

describe.runIf(servicesRequired && !reachable)("content newer than the plugin (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("content newer than the plugin", () => {
	const logged: string[] = [];
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let app: Express;
	let ada: SignedInInstructor;
	let bob: SignedInInstructor;
	let collectionId: string;
	let session: Session;
	let sam: string;
	/** A question both sides can read, beside the newer one. */
	let readableId: string;
	let newerId: string;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		const built = createPluginApp({
			postgres,
			registry: createServerRegistry([mcqServerPlugin, shortPlugin, checkedPlugin]),
			log: (message) => logged.push(message),
		});
		app = built.app;
		ada = await signIn(app, built.oidc, "Ada");
		bob = await signIn(app, built.oidc, "Bob");
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	const as = (who: SignedInInstructor, method: "get" | "post" | "put" | "delete", path: string, body?: object) =>
		request(app)[method](path).set("Cookie", who.cookie).set("Content-Type", "application/json").send(body);
	const asSam = (method: "get" | "post" | "put", path: string, body?: object) =>
		request(app)[method](`/api/participants/me/${path}`).set("Cookie", sam).send(body);

	const questionsPath = (suffix = "") => `/api/collections/${collectionId}/questions${suffix}`;

	async function store(type: string, contentVersion: number, content: unknown): Promise<string> {
		const [{ id }] = await postgres.db
			.insert(questions)
			.values({ collectionId, type, prompt: "Capital of France?", content, contentVersion, position: 1 })
			.returning({ id: questions.id });
		return id;
	}

	/** Puts a question on screen, pinned at its head's content version, as a replica that could read it did. */
	async function putOnScreen(questionId: string, changes: Partial<typeof sessions.$inferInsert> = {}): Promise<void> {
		const [head] = await postgres.db.select({ contentVersion: questions.contentVersion }).from(questions).where(eq(questions.id, questionId));
		await pinHead(postgres.db, session.id, questionId);
		await postgres.db.update(questionVersions).set(head).where(eq(questionVersions.questionId, questionId));
		await postgres.db
			.update(sessions)
			.set({ currentQuestionId: questionId, ...changes })
			.where(eq(sessions.id, session.id));
	}

	/** Every row a refused request must leave alone. */
	const rows = async () => ({
		questions: await postgres.db.select().from(questions).where(eq(questions.collectionId, collectionId)).orderBy(questions.id),
		sessions: await postgres.db.select().from(sessions).where(eq(sessions.collectionId, collectionId)),
		pins: await postgres.db.select().from(sessionQuestions).where(eq(sessionQuestions.sessionId, session.id)),
		responses: await postgres.db.select().from(responses).where(eq(responses.sessionId, session.id)),
	});

	function expectNewer(res: Response): void {
		expect(res.status, res.text).toBe(409);
		expect(res.body).toEqual({ error: QUESTION_NEEDS_NEWER_PLUGIN });
	}

	beforeEach(async () => {
		const collection = await as(ada, "post", "/api/collections", { title: "Capitals" });
		collectionId = collection.body.collection.id;
		const readable = await as(ada, "post", questionsPath(), mcqInput());
		expect(readable.status, readable.text).toBe(201);
		readableId = readable.body.question.id;
		newerId = await store(SHORT_TYPE, 3, NEWER_CONTENT);
		session = sessionResponseSchema.parse((await as(ada, "post", `/api/collections/${collectionId}/sessions`, {})).body).session;
		const joined = await request(app).post("/api/participants").send({ joinCode: session.joinCode, displayName: "Sam" });
		sam = `${PARTICIPANT_COOKIE_NAME}=${participantToken(joined)}`;
		logged.length = 0;
	});

	const replacement = { type: SHORT_TYPE, prompt: "Changed?", content: { answers: ["Rome"] } };

	/** A question of the newer content as its instructor reads it. */
	const newerAsRead = () => ({ id: newerId, type: SHORT_TYPE, content: NEWER_CONTENT, needsNewerPlugin: true });

	it("lists it with its content as stored, marked, beside the others unchanged", async () => {
		const readable = await as(ada, "get", questionsPath(`/${readableId}`));
		const before = await rows();

		const listed = await as(ada, "get", questionsPath());

		expect(listed.status, listed.text).toBe(200);
		const { questions: found } = questionListResponseSchema.parse(listed.body);
		expect(found).toEqual([readable.body.question, expect.objectContaining(newerAsRead())]);
		expect(found[0]).not.toHaveProperty("needsNewerPlugin");
		expect(await rows()).toEqual(before);
		expect(logged).toEqual([]);
	});

	it("reads it on its own the same way", async () => {
		const listed = await as(ada, "get", questionsPath());

		const read = await as(ada, "get", questionsPath(`/${newerId}`));

		expect(read.status, read.text).toBe(200);
		expect(read.body.question).toMatchObject(newerAsRead());
		expect(read.body.question).toEqual(listed.body.questions[1]);
		expect(logged).toEqual([]);
	});

	it("reorders its collection, keeping what is stored", async () => {
		const res = await as(ada, "put", questionsPath("/order"), { questionIds: [newerId, readableId] });

		expect(res.status, res.text).toBe(200);
		expect(res.body.questions).toMatchObject([{ ...newerAsRead(), position: 0 }, { id: readableId, position: 1 }]);
		const [stored] = await postgres.db.select().from(questions).where(eq(questions.id, newerId));
		expect(stored).toMatchObject({ content: NEWER_CONTENT, contentVersion: 3, position: 0 });
	});

	// Its checker cannot read the new answer, so a 400 would show that it was asked before the question was looked at.
	it("answers 409 to replacing one whose type is checked, before its checker is asked, changing nothing", async () => {
		const checkedId = await store(SHORT_CHECKED_TYPE, 3, NEWER_CONTENT);
		const before = await rows();

		expectNewer(await as(ada, "put", questionsPath(`/${checkedId}`), { ...replacement, type: SHORT_CHECKED_TYPE }));

		expect(await rows()).toEqual(before);
	});

	it.each<[string, () => PromiseLike<Response>]>([
		["replacing it", () => as(ada, "put", questionsPath(`/${newerId}`), replacement)],
		["opening it", () => as(ada, "put", `/api/sessions/${session.id}/current-question`, { questionId: newerId })],
		["reading its results before it was opened", () => as(ada, "get", `/api/sessions/${session.id}/questions/${newerId}/results`)],
	])("answers 409 to %s, changing nothing", async (_what, ask) => {
		const before = await rows();

		expectNewer(await ask());

		expect(await rows()).toEqual(before);
		expect(logged).toEqual([]);
	});

	it.each<[string, () => PromiseLike<Response>]>([
		["the student's question", () => asSam("get", "question")],
		["an answer", () => asSam("put", "response", { questionId: newerId, answer: { type: SHORT_TYPE, text: "Paris" } })],
		["its results", () => as(ada, "get", `/api/sessions/${session.id}/questions/${newerId}/results`)],
	])("answers 409 to %s while it is on screen, changing nothing", async (_what, ask) => {
		await putOnScreen(newerId);
		const before = await rows();

		expectNewer(await ask());

		expect(await rows()).toEqual(before);
		expect(logged).toEqual([]);
	});

	it("answers 409 to a student whose feedback on it was revealed", async () => {
		await putOnScreen(newerId, { questionClosed: true, answerRevealed: true });

		expectNewer(await asSam("get", "question"));
	});

	it("answers 409 to the preview of an answer to one whose type is checked", async () => {
		const checkedId = await store(SHORT_CHECKED_TYPE, 3, NEWER_CONTENT);
		await putOnScreen(checkedId);

		expectNewer(await asSam("post", "preview", { questionId: checkedId, latex: "x+1" }));

		expect(logged).toEqual([]);
	});

	// Such a create reads the whole collection first, to see whether it has room.
	it("does not stop a new question of a checked type", async () => {
		const res = await as(ada, "post", questionsPath(), { type: SHORT_CHECKED_TYPE, prompt: "?", content: { answers: ["Paris"] } });

		expect(res.status, res.text).toBe(201);
		expect(logged).toEqual([]);
	});

	it("lets the instructor take it off the screen, delete it and go on with the others", async () => {
		await putOnScreen(newerId);

		expect((await as(ada, "put", `/api/sessions/${session.id}/current-question`, { questionId: readableId })).status).toBe(200);
		expect((await asSam("get", "question")).body.question.id).toBe(readableId);
		expect((await as(ada, "put", `/api/sessions/${session.id}/current-question`, { questionId: null })).status).toBe(200);
		expect((await as(ada, "delete", questionsPath(`/${newerId}`))).status).toBe(204);
		expect((await as(ada, "get", questionsPath())).status).toBe(200);
	});

	it("goes on showing a session the older version it pinned", async () => {
		const id = await store(SHORT_TYPE, 2, { answers: ["Paris"] });
		expect((await as(ada, "put", `/api/sessions/${session.id}/current-question`, { questionId: id })).status).toBe(200);
		const answered = await asSam("put", "response", { questionId: id, answer: { type: SHORT_TYPE, text: "Paris" } });
		expect(answered.status, answered.text).toBe(200);
		await postgres.db.update(questions).set({ content: NEWER_CONTENT, contentVersion: 3 }).where(eq(questions.id, id));

		const shown = await asSam("get", "question");
		expect(shown.body).toMatchObject({ question: { id }, answer: { text: "Paris" } });
		// The question as it is now needs a newer plugin, but the version shown does not.
		expect(shown.body.question).not.toHaveProperty("needsNewerPlugin");
		expect((await as(ada, "get", questionsPath(`/${id}`))).body.question).toMatchObject({ needsNewerPlugin: true });
		const results = await as(ada, "get", `/api/sessions/${session.id}/questions/${id}/results`);
		expect(results.status, results.text).toBe(200);
		expect(results.body.results).toMatchObject({ responseCount: 1 });
		expect(results.body.question).toMatchObject({ content: { answers: ["Paris"] } });
		expect(results.body.question).not.toHaveProperty("needsNewerPlugin");
	});

	it("tells instructor B nothing of it: the same 404 as for a question that does not exist", async () => {
		const missing = randomUUID();
		for (const ask of [
			(id: string) => as(bob, "get", questionsPath(`/${id}`)),
			(id: string) => as(bob, "put", questionsPath(`/${id}`), replacement),
			(id: string) => as(bob, "delete", questionsPath(`/${id}`)),
			(id: string) => as(bob, "put", `/api/sessions/${session.id}/current-question`, { questionId: id }),
			(id: string) => as(bob, "get", `/api/sessions/${session.id}/questions/${id}/results`),
		]) {
			const adas = await ask(newerId);
			expect(adas.status, adas.text).toBe(404);
			expect(adas.body).toEqual((await ask(missing)).body);
		}
		const listed = await as(bob, "get", questionsPath());
		expect(listed.status, listed.text).toBe(404);
	});

	it.each([
		["at the version the plugin writes", 2, { answers: "hunter2" }],
		["at an older version its upgrade cannot read", 1, { answers: ["hunter2"] }],
	])("still answers 500 for corrupt content stored %s, and never logs it", async (_what, contentVersion, content) => {
		const corruptId = await store(SHORT_TYPE, contentVersion, content);

		const res = await as(ada, "get", questionsPath(`/${corruptId}`));

		expect(res.status, res.text).toBe(500);
		expect((await as(ada, "get", questionsPath())).status).toBe(500);
		expect(logged.join("\n")).toContain(corruptId);
		expect(logged.join("\n")).not.toContain("hunter2");
	});
});
