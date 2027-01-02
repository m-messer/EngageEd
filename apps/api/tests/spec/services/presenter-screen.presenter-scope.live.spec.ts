import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sessionPresenters } from "@engageed/db";
import { createServerRegistry } from "@engageed/plugin-sdk/server";
import { mcqServerPlugin } from "@engageed/plugins";
import { collectionResponseSchema, type Session, sessionResponseSchema } from "@engageed/shared";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createPresenterScreenService, type PresenterScreenService } from "../../../src/services/presenter-screen";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { createPluginApp } from "../../support/plugins";
import { createQuestion, mcqInput } from "../../support/questions";
import { createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../support/services";

// The screen service read with a paired projector's scope (ADR-017): the
// session's screen only while the projector's row is of that session and not
// revoked, checked in the same query that reads the screen.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.skipIf(!reachable && !servicesRequired)("presenter screen service with a presenter's scope", () => {
	const registry = createServerRegistry([mcqServerPlugin]);
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let app: Express;
	let ada: SignedInInstructor;
	let screens: PresenterScreenService;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		const built = createPluginApp({ postgres, registry });
		app = built.app;
		screens = createPresenterScreenService(postgres.db, { registry, resultsQueue: built.resultsQueue, log: () => undefined });
		ada = await signIn(app, built.oidc, "Ada");
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	async function started(): Promise<Session> {
		const collection = await request(app).post("/api/collections").set("Cookie", ada.cookie).send({ title: "Week 12" });
		const collectionId = collectionResponseSchema.parse(collection.body).collection.id;
		await createQuestion(app, ada, collectionId, mcqInput("Which is a vector?", 3));
		const begun = await request(app).post(`/api/collections/${collectionId}/sessions`).set("Cookie", ada.cookie).send({});
		return sessionResponseSchema.parse(begun.body).session;
	}

	async function presenterOf(sessionId: string): Promise<string> {
		const [row] = await postgres.db.insert(sessionPresenters).values({ sessionId }).returning({ id: sessionPresenters.id });
		return row.id;
	}

	it("gives the screen of the session a projector is paired with, the same as its owner reads", async () => {
		const session = await started();
		const presenterId = await presenterOf(session.id);

		const screen = await screens.screen(session.id, { presenterId });

		expect(screen).toEqual(await screens.screen(session.id, { ownerId: ada.id }));
		expect(screen?.sessionId).toBe(session.id);
	});

	it("gives nothing for a revoked projector, another session's projector or an unknown one", async () => {
		const session = await started();
		const other = await started();
		const revoked = await presenterOf(session.id);
		await postgres.db.update(sessionPresenters).set({ revokedAt: new Date() }).where(eq(sessionPresenters.id, revoked));
		const otherPresenter = await presenterOf(other.id);

		expect(await screens.screen(session.id, { presenterId: revoked })).toBeUndefined();
		expect(await screens.screen(session.id, { presenterId: otherPresenter })).toBeUndefined();
		expect(await screens.screen(session.id, { presenterId: randomUUID() })).toBeUndefined();
		expect(await screens.screen(session.id, { presenterId: "not-a-uuid" })).toBeUndefined();
	});
});
