import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import {
	collectionResponseSchema,
	type McqQuestion,
	questionResultsResponseSchema,
	sessionResponseSchema,
} from "@engageed/shared";
import { createCollectionsRouter } from "../../../src/routes/collections";
import { createQuestionsRouter } from "../../../src/routes/questions";
import { createCollectionSessionsRouter, createSessionsRouter } from "../../../src/routes/sessions";
import { createCollectionStore } from "../../../src/services/collections";
import { createLiveSessionStore } from "../../../src/services/live-sessions";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createQuestionStore } from "../../../src/services/questions";
import { createResponseStore, type ResponseStore } from "../../../src/services/responses";
import type { ResultsQueue } from "../../../src/services/results-queue";
import { createUserStore } from "../../../src/services/users";
import { createTestApp, type FakeOidc } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { createQuestion, mcqInput } from "../../support/questions";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../support/services";

// Integration test: the session routes over the real stores in a throwaway
// Postgres database. The results' version comes from a stand-in queue, so
// Valkey is not needed. What the acceptance specs do not show about the
// results route: the question it sends with the tally.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("session routes (database required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but no usable Postgres answered");
	});
});

describe.skipIf(!reachable)("session routes against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let app: Express;
	let oidc: FakeOidc;
	let responses: ResponseStore;
	let ada: SignedInInstructor;

	const query = async (text: string, params: unknown[] = []) => (await postgres.db.$client.query(text, params)).rows;
	const resultsQueue: ResultsQueue = { notify: async () => undefined, version: async () => 0 };

	/** A live session of a new collection of Ada's with one MCQ, and one participant of it. */
	async function liveSession() {
		const created = await request(app).post("/api/collections").set("Cookie", ada.cookie).send({ title: "Week 9" }).expect(201);
		const collection = collectionResponseSchema.parse(created.body).collection;
		const question = (await createQuestion(app, ada, collection.id, mcqInput("Which is a scalar?", 3))) as McqQuestion;
		const started = await request(app).post(`/api/collections/${collection.id}/sessions`).set("Cookie", ada.cookie).send({});
		expect(started.status, started.text).toBe(201);
		const session = sessionResponseSchema.parse(started.body).session;
		const [{ id: participantId }] = await query("insert into participants (session_id, display_name) values ($1, 'Sam') returning id", [
			session.id,
		]);
		return { session, question, participantId: participantId as string };
	}

	const setCurrent = (sessionId: string, questionId: string | null) =>
		request(app).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", ada.cookie).send({ questionId }).expect(200);

	async function results(sessionId: string, questionId: string) {
		const res = await request(app).get(`/api/sessions/${sessionId}/questions/${questionId}/results`).set("Cookie", ada.cookie);
		expect(res.status, res.text).toBe(200);
		return questionResultsResponseSchema.parse(res.body);
	}

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		responses = createResponseStore(postgres.db);
		const sessions = createLiveSessionStore(postgres.db);
		({ app, oidc } = createTestApp({
			users: createUserStore(postgres.db),
			routers: [
				{ path: "/api/collections", router: createCollectionsRouter({ collections: createCollectionStore(postgres.db) }) },
				{ path: "/api/collections/:collectionId/questions", router: createQuestionsRouter({ questions: createQuestionStore(postgres.db) }) },
				{ path: "/api/collections/:collectionId/sessions", router: createCollectionSessionsRouter({ sessions }) },
				{ path: "/api/sessions", router: createSessionsRouter({ sessions, events: { sessionChanged: () => undefined }, responses, resultsQueue }) },
			],
		}));
		ada = await signIn(app, oidc, "Ada");
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	describe("GET /api/sessions/:sessionId/questions/:questionId/results", () => {
		it("sends the question as the session showed it, with whether it has responses and is on screen now", async () => {
			const { session, question, participantId } = await liveSession();
			await setCurrent(session.id, question.id);
			await responses.submit({ participantId, sessionId: session.id }, question.id, {
				type: "mcq",
				optionIds: [question.content.options[1].id],
			});

			const open = await results(session.id, question.id);
			expect(open.question).toEqual({ ...question, hasResponses: true, inUse: true, updatedAt: open.question.updatedAt });
			expect(open.results.questionId).toBe(open.question.id);

			await setCurrent(session.id, null);
			const closed = await results(session.id, question.id);
			expect(closed.question).toMatchObject({ id: question.id, prompt: "Which is a scalar?", hasResponses: true, inUse: false });
			expect(closed.question.type === "mcq" && closed.question.content.options.map((option) => option.text)).toEqual(
				question.content.options.map((option) => option.text),
			);
		});

		it("sends a question nobody has answered or opened with both flags false", async () => {
			const { session, question } = await liveSession();

			const body = await results(session.id, question.id);

			expect(body.question).toMatchObject({ id: question.id, prompt: question.prompt, hasResponses: false, inUse: false });
			expect(body.results.responseCount).toBe(0);
		});
	});
});
