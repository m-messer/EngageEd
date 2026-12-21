import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { z } from "zod";
import {
	collectionResponseSchema,
	currentQuestionEnvelopeResponseSchema,
	errorResponseSchema,
	QUESTION_TYPE_UNAVAILABLE,
	sessionResponseSchema,
} from "@engageed/shared";
import { createQuestionRegistry } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { shortManifest, shortPlugin } from "@engageed/plugin-sdk/testing";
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

// GET /api/participants/me/question sends a question's student content only
// as its plugin's studentContent schema parses it (ADR-011, ADR-015): a
// plugin whose toStudentContent leaks the stored answers never sends them.
// Against a live Postgres; skipped when it does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("student content route (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but no usable Postgres answered");
	});
});

const STRIPPED_TYPE = "org.example.short-leaky";
const REFUSED_TYPE = "org.example.short-leaky-strict";

/** The short answer plugin under another id, whose toStudentContent hands back the stored answers and a verdict. */
function leakyShort(type: string, studentContent: z.ZodType): ServerQuestionPlugin {
	const plugin = {
		...shortPlugin,
		manifest: { ...shortManifest, id: type },
		type,
		shared: { ...shortPlugin.shared, schemas: { ...shortPlugin.shared.schemas, studentContent } },
		server: {
			...shortPlugin.server,
			toStudentContent: (content: { answers: string[] }) => ({ ...content, correct: true }),
		},
	};
	return plugin as unknown as ServerQuestionPlugin;
}

describe.skipIf(!reachable)("GET /api/participants/me/question with a plugin that leaks its answers", () => {
	const registry = createQuestionRegistry([
		// Its schema lists nothing and strips the rest.
		leakyShort(STRIPPED_TYPE, z.object({})),
		// Its schema is strict, as the short answer plugin's is, and refuses the rest.
		leakyShort(REFUSED_TYPE, z.object({}).strict()),
	]);
	const logged: string[] = [];
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let app: Express;
	let oidc: FakeOidc;
	let ada: SignedInInstructor;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		({ app, oidc } = createPluginApp({ postgres, registry, log: (message) => logged.push(message) }));
		ada = await signIn(app, oidc, "Ada");
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	/** A live session of Ada's showing a new question of `type` whose accepted answer is Paris, and a student's cookie. */
	async function studentShown(type: string): Promise<string> {
		const collection = await request(app).post("/api/collections").set("Cookie", ada.cookie).send({ title: "Capitals" });
		expect(collection.status, collection.text).toBe(201);
		const collectionId = collectionResponseSchema.parse(collection.body).collection.id;
		const question = await request(app)
			.post(`/api/collections/${collectionId}/questions`)
			.set("Cookie", ada.cookie)
			.send({ type, prompt: "What is the capital of France?", content: { answers: ["Paris"] } });
		expect(question.status, question.text).toBe(201);
		const started = await request(app).post(`/api/collections/${collectionId}/sessions`).set("Cookie", ada.cookie).send({});
		expect(started.status, started.text).toBe(201);
		const session = sessionResponseSchema.parse(started.body).session;
		const opened = await request(app)
			.put(`/api/sessions/${session.id}/current-question`)
			.set("Cookie", ada.cookie)
			.send({ questionId: question.body.question.id });
		expect(opened.status, opened.text).toBe(200);
		const joined = await request(app).post("/api/participants").send({ joinCode: session.joinCode, displayName: "Sam" });
		expect(joined.status, joined.text).toBe(201);
		return `${PARTICIPANT_COOKIE_NAME}=${participantToken(joined)}`;
	}

	it("sends the content as the plugin's schema strips it: no answers, no verdict", async () => {
		const cookie = await studentShown(STRIPPED_TYPE);

		const res = await request(app).get("/api/participants/me/question").set("Cookie", cookie);

		expect(res.status, res.text).toBe(200);
		expect(currentQuestionEnvelopeResponseSchema.strict().parse(res.body).question).toMatchObject({
			type: STRIPPED_TYPE,
			content: {},
		});
		expect(res.text).not.toMatch(/answers|correct|Paris/);
	});

	it("answers 409, as a type that is not installed, when the plugin's schema refuses its content, and logs no content", async () => {
		const cookie = await studentShown(REFUSED_TYPE);
		logged.length = 0;

		const res = await request(app).get("/api/participants/me/question").set("Cookie", cookie);

		expect(res.status, res.text).toBe(409);
		expect(errorResponseSchema.strict().parse(res.body)).toEqual({ error: QUESTION_TYPE_UNAVAILABLE });
		expect(res.text).not.toMatch(/answers|correct|Paris/);
		expect(logged.join("\n")).not.toMatch(/Paris/);
	});
});
