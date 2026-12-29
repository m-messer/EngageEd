import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Express } from "express";
import request, { type Response } from "supertest";
import { questions } from "@engageed/db";
import { AnswerError } from "@engageed/plugin-sdk";
import { createServerRegistry, type ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { SHORT_CHECKED_TYPE, shortCheckedPlugin } from "@engageed/plugin-sdk/testing";
import { QUESTION_NEEDS_NEWER_PLUGIN, type Session, sessionResponseSchema } from "@engageed/shared";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { participantToken, PARTICIPANT_COOKIE_NAME } from "../../support/participants";
import { createPluginApp } from "../../support/plugins";
import { createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../support/services";

// F15 (ADR-016): what an installed plugin's code throws while it handles a
// request may quote a student's answer, so the log names the plugin and
// repeats none of it. Also here, over the same app: reopening a question
// whose head needs a newer plugin than the version the session pinned.
// Against a live Postgres; skipped when it does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

type Step = "toStoredContent" | "toStudentContent" | "validateAnswer" | "summarise" | "feedbackFor" | "referencesToCheck" | "previewSettings";

let failing: Step | undefined;
/** What the failing step throws. */
let thrown: Error;

/** A step of the plugin's that throws its own words while a test has it fail. */
function failingAt<Arguments extends unknown[], Result>(step: Step, run: (...given: Arguments) => Result): (...given: Arguments) => Result {
	return (...given) => {
		if (failing === step) {
			throw thrown;
		}
		return run(...given);
	};
}

const { shared, server } = shortCheckedPlugin;
const checked = shortCheckedPlugin.checked as NonNullable<typeof shortCheckedPlugin.checked>;
const plugin = {
	...shortCheckedPlugin,
	shared: {
		...shared,
		summarise: failingAt("summarise", shared.summarise),
		feedbackFor: failingAt("feedbackFor", shared.feedbackFor),
	},
	server: {
		...server,
		toStoredContent: failingAt("toStoredContent", server.toStoredContent),
		toStudentContent: failingAt("toStudentContent", server.toStudentContent),
		validateAnswer: failingAt("validateAnswer", server.validateAnswer),
	},
	checked: {
		...checked,
		createChecker: () => ({ check: async () => ({ correct: true }), equivalent: async () => true }),
		referencesToCheck: failingAt("referencesToCheck", checked.referencesToCheck),
		previewSettings: failingAt("previewSettings", checked.previewSettings),
	},
} as unknown as ServerQuestionPlugin;

describe.runIf(servicesRequired && !reachable)("a plugin whose code fails (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("a question of an installed type", () => {
	const logged: string[] = [];
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let app: Express;
	let ada: SignedInInstructor;
	let collectionId: string;
	let questionId: string;
	let session: Session;
	let sam: string;

	const input = { type: SHORT_CHECKED_TYPE, prompt: "Capital of France?", content: { answers: ["Paris"] } };

	const asAda = (method: "get" | "post" | "put", path: string, body?: object) =>
		request(app)[method](path).set("Cookie", ada.cookie).set("Content-Type", "application/json").send(body);
	const asSam = (method: "get" | "post" | "put", path: string, body?: object) =>
		request(app)[method](`/api/participants/me/${path}`).set("Cookie", sam).send(body);
	const open = (id: string | null) => asAda("put", `/api/sessions/${session.id}/current-question`, { questionId: id });
	const answer = () => asSam("put", "response", { questionId, answer: { type: SHORT_CHECKED_TYPE, text: "Paris" } });
	const results = () => asAda("get", `/api/sessions/${session.id}/questions/${questionId}/results`);

	async function reveal(): Promise<void> {
		await asAda("post", `/api/sessions/${session.id}/close-question`, { questionId });
		await asAda("put", `/api/sessions/${session.id}/answer-revealed`, { questionId, revealed: true });
	}

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		const built = createPluginApp({ postgres, registry: createServerRegistry([plugin]), log: (message) => logged.push(message) });
		app = built.app;
		ada = await signIn(app, built.oidc, "Ada");
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	beforeEach(async () => {
		failing = undefined;
		thrown = new Error("hunter2");
		collectionId = (await asAda("post", "/api/collections", { title: "Capitals" })).body.collection.id;
		const created = await asAda("post", `/api/collections/${collectionId}/questions`, input);
		expect(created.status, created.text).toBe(201);
		questionId = created.body.question.id;
		session = sessionResponseSchema.parse((await asAda("post", `/api/collections/${collectionId}/sessions`, {})).body).session;
		sam = `${PARTICIPANT_COOKIE_NAME}=${participantToken(await request(app).post("/api/participants").send({ joinCode: session.joinCode, displayName: "Sam" }))}`;
		expect((await open(questionId)).status).toBe(200);
		logged.length = 0;
	});

	it.each<[Step, () => PromiseLike<Response>]>([
		["toStoredContent", () => asAda("post", `/api/collections/${collectionId}/questions`, input)],
		["referencesToCheck", () => asAda("post", `/api/collections/${collectionId}/questions`, input)],
		["toStudentContent", () => asSam("get", "question")],
		["validateAnswer", answer],
		["summarise", results],
		["feedbackFor", () => reveal().then(() => asSam("get", "question"))],
		["previewSettings", () => asSam("post", "preview", { questionId, latex: "x+1" })],
	])("answers 500 when its %s throws, and logs the plugin's id without its words", async (step, ask) => {
		failing = step;

		const res = await ask();

		expect(res.status, res.text).toBe(500);
		expect(logged.join("\n")).toContain(SHORT_CHECKED_TYPE);
		expect(logged.join("\n")).not.toContain("hunter2");
		expect(res.text).not.toContain("hunter2");
	});

	it("logs none of its words either when a step that refuses nothing throws the error an answer is refused with", async () => {
		failing = "summarise";
		thrown = new AnswerError("hunter2");

		const res = await results();

		expect(res.status, res.text).toBe(500);
		expect(logged.join("\n")).toContain(SHORT_CHECKED_TYPE);
		expect(logged.join("\n")).not.toContain("hunter2");
	});

	/** Stores the question again as a newer version of its plugin would. */
	async function rewriteByNewerPlugin(): Promise<void> {
		expect((await open(null)).status).toBe(200);
		await postgres.db
			.update(questions)
			.set({ content: { accepted: "hunter2" }, contentVersion: shared.contentVersion + 1 })
			.where(eq(questions.id, questionId));
	}

	it("reopens at the readable version it is kept at once it has been answered, though its head needs a newer plugin", async () => {
		expect((await answer()).status).toBe(200);
		await rewriteByNewerPlugin();

		const reopened = await open(questionId);

		expect(reopened.status, reopened.text).toBe(200);
		expect((await asSam("get", "question")).body).toMatchObject({ question: { id: questionId }, answer: { text: "Paris" } });
	});

	it("does not reopen at a head that needs a newer plugin while nobody has answered it", async () => {
		await rewriteByNewerPlugin();

		const reopened = await open(questionId);

		expect(reopened.status).toBe(409);
		expect(reopened.body).toEqual({ error: QUESTION_NEEDS_NEWER_PLUGIN });
	});
});
