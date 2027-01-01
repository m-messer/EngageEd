import { randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServerRegistry } from "@engageed/plugin-sdk/server";
import { mcqServerPlugin } from "@engageed/plugins";
import { collectionResponseSchema, presenterScreenSchema, type Session, sessionResponseSchema } from "@engageed/shared";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { createPluginApp } from "../../support/plugins";
import {
	type CreatePresenterScreenService,
	loadPresenterScreenSeam,
	type PresenterScreenService,
	presenterScreenSeamProblems,
	screensOption,
} from "../../support/presenter-screen";
import { createQuestion, mcqInput } from "../../support/questions";
import { createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../support/services";

// F19 "presenter view", slice screen (ADR-017): the screen service, called
// directly, as the instructor's screen route calls it and the paired
// projector's route will. It takes the session's id and the scope its caller
// has already authorised, and gives the screen, or nothing for a session
// outside that scope. Against a live Postgres; skipped when it does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("presenter screen service (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("presenter screen service against live Postgres", () => {
	const registry = createServerRegistry([mcqServerPlugin]);
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let app: Express;
	let ada: SignedInInstructor;
	let bob: SignedInInstructor;
	let create: CreatePresenterScreenService | undefined;
	let service: PresenterScreenService | undefined;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		create = await loadPresenterScreenSeam();
		const built = createPluginApp({ postgres, registry, sessionsRouter: screensOption(create) });
		app = built.app;
		service = create?.(postgres.db, { registry, resultsQueue: built.resultsQueue, log: () => undefined });
		ada = await signIn(app, built.oidc, "Ada");
		bob = await signIn(app, built.oidc, "Bob");
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	/** The service, which the first test requires to have loaded. */
	function screens(): PresenterScreenService {
		expect(presenterScreenSeamProblems()).toEqual([]);
		return service as PresenterScreenService;
	}

	/** A live session of Ada's with two MCQs, the first on screen. */
	async function started(): Promise<Session> {
		const collection = await request(app).post("/api/collections").set("Cookie", ada.cookie).send({ title: "Week 12" });
		const collectionId = collectionResponseSchema.parse(collection.body).collection.id;
		const first = await createQuestion(app, ada, collectionId, mcqInput("Which is a vector?", 3));
		await createQuestion(app, ada, collectionId, mcqInput("Which is a scalar?", 3));
		const begun = await request(app).post(`/api/collections/${collectionId}/sessions`).set("Cookie", ada.cookie).send({});
		const session = sessionResponseSchema.parse(begun.body).session;
		const opened = await request(app)
			.put(`/api/sessions/${session.id}/current-question`)
			.set("Cookie", ada.cookie)
			.send({ questionId: first.id });
		expect(opened.status, opened.text).toBe(200);
		return sessionResponseSchema.parse(opened.body).session;
	}

	it("exports createPresenterScreenService from src/services/presenter-screen.ts", () => {
		expect(presenterScreenSeamProblems()).toEqual([]);
		expect(typeof service?.screen).toBe("function");
	});

	it("gives the owner's session's screen, as the contract parses it, the same as the route answers", async () => {
		const session = await started();

		const screen = await screens().screen(session.id, { ownerId: ada.id });
		const route = await request(app).get(`/api/sessions/${session.id}/screen`).set("Cookie", ada.cookie);

		expect(presenterScreenSchema.parse(screen)).toMatchObject({
			sessionId: session.id,
			status: "live",
			joinCode: session.joinCode,
			updatedAt: session.updatedAt,
			question: { id: session.currentQuestionId, number: 1, view: { kind: "student" } },
		});
		expect(route.status, route.text).toBe(200);
		expect(route.body.screen).toEqual(screen);
	});

	it("gives nothing for another owner's session, an unknown id or one that is not a UUID, without throwing", async () => {
		const session = await started();

		expect(await screens().screen(session.id, { ownerId: bob.id })).toBeUndefined();
		expect(await screens().screen(randomUUID(), { ownerId: ada.id })).toBeUndefined();
		expect(await screens().screen("abc", { ownerId: ada.id })).toBeUndefined();
	});

	it("reads an id in upper case as the same session", async () => {
		const session = await started();

		const screen = await screens().screen(session.id.toUpperCase(), { ownerId: ada.id });

		expect(presenterScreenSchema.parse(screen)).toMatchObject({ sessionId: session.id });
	});
});
