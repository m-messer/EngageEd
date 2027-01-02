import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { collectionResponseSchema, errorResponseSchema, PREVIEW_NOT_SUPPORTED, sessionResponseSchema } from "@engageed/shared";
import { createQuestionRegistry } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { SHORT_CHECKED_TYPE, shortCheckedPlugin } from "@engageed/plugin-sdk/testing";
import { questions } from "@engageed/db";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import type { FakeOidc } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { PARTICIPANT_COOKIE_NAME, participantToken } from "../../support/participants";
import { createPluginApp } from "../../support/plugins";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../support/services";

// A Q&A slot of a third-party type (F18): a plugin that sets
// audienceQuestions and also has a checker part. Its questions still take
// questions, not answers, so the student's parse preview is refused as for a
// type with no checker. Against a live Postgres; skipped when it does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("a checked Q&A slot's routes (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but no usable Postgres answered");
	});
});

/** The checked short answer plugin, flagged as collecting audience questions. */
const checkedSlot = {
	...shortCheckedPlugin,
	shared: { ...shortCheckedPlugin.shared, audienceQuestions: true },
} as unknown as ServerQuestionPlugin;

describe.skipIf(!reachable)("a Q&A slot of a type with a checker", () => {
	const registry = createQuestionRegistry([checkedSlot]);
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let app: Express;
	let oidc: FakeOidc;
	let ada: SignedInInstructor;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		({ app, oidc } = createPluginApp({ postgres, registry }));
		ada = await signIn(app, oidc, "Ada");
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	/** A live session of Ada's showing a new slot, a student's cookie and the slot's id. */
	async function slotShown(): Promise<{ cookie: string; questionId: string }> {
		const collection = await request(app).post("/api/collections").set("Cookie", ada.cookie).send({ title: "Questions" });
		expect(collection.status, collection.text).toBe(201);
		const collectionId = collectionResponseSchema.parse(collection.body).collection.id;
		// Seeded, since authoring would ask the fake checker about its accepted answers.
		const [{ id: questionId }] = await postgres.db
			.insert(questions)
			.values({ collectionId, type: SHORT_CHECKED_TYPE, position: 0, prompt: "Any questions?", content: { answers: ["Paris"] } })
			.returning({ id: questions.id });
		const started = await request(app).post(`/api/collections/${collectionId}/sessions`).set("Cookie", ada.cookie).send({});
		expect(started.status, started.text).toBe(201);
		const session = sessionResponseSchema.parse(started.body).session;
		const opened = await request(app).put(`/api/sessions/${session.id}/current-question`).set("Cookie", ada.cookie).send({ questionId });
		expect(opened.status, opened.text).toBe(200);
		const joined = await request(app).post("/api/participants").send({ joinCode: session.joinCode, displayName: "Sam" });
		expect(joined.status, joined.text).toBe(201);
		return { cookie: `${PARTICIPANT_COOKIE_NAME}=${participantToken(joined)}`, questionId };
	}

	it("tells the student who joins that Q&A is open in the slot", async () => {
		const { cookie } = await slotShown();

		const res = await request(app).get("/api/participants/me").set("Cookie", cookie);

		expect(res.status, res.text).toBe(200);
		expect(res.body.session.qa).toMatchObject({ open: true, slot: true });
	});

	it("answers 400 PREVIEW_NOT_SUPPORTED to a preview while the slot is open", async () => {
		const { cookie, questionId } = await slotShown();

		const res = await request(app).post("/api/participants/me/preview").set("Cookie", cookie).send({ questionId, latex: "x" });

		expect(res.status, res.text).toBe(400);
		expect(errorResponseSchema.strict().parse(res.body)).toEqual({ error: PREVIEW_NOT_SUPPORTED });
	});
});
