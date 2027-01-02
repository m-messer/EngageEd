import { eq } from "drizzle-orm";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { questions, questionVersions, sessions } from "@engageed/db";
import { createQuestionRegistry } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { SHORT_TYPE, shortManifest, shortPlugin } from "@engageed/plugin-sdk/testing";
import { collectionResponseSchema, type Session, sessionResponseSchema } from "@engageed/shared";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createPresenterScreenService, type PresenterScreenService } from "../../../src/services/presenter-screen";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { pinHead } from "../../support/pins";
import { createPluginApp } from "../../support/plugins";
import { createQuestion } from "../../support/questions";
import { createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../support/services";

// The screen service when a question's stored content or its plugin fails:
// the projector gets the prompt and why, the log a line naming the question
// or the plugin and never the content, and nothing throws. Against a live
// Postgres; skipped when it does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("presenter screen failures (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

/** The short answer plugin under another id, with `changes` to its shared and server parts. */
function shortWith(type: string, changes: { shared?: object; server?: object }): ServerQuestionPlugin {
	const plugin = {
		...shortPlugin,
		manifest: { ...shortManifest, id: type },
		type,
		shared: { ...shortPlugin.shared, ...changes.shared },
		server: { ...shortPlugin.server, ...changes.server },
	};
	return plugin as unknown as ServerQuestionPlugin;
}

const STUDENT_THROWS_TYPE = "org.example.short-student-throws";
const TALLY_THROWS_TYPE = "org.example.short-tally-throws";

describe.skipIf(!reachable)("presenter screen failures against live Postgres", () => {
	const logged: string[] = [];
	const log = (message: string) => logged.push(message);
	const registry = createQuestionRegistry([
		shortPlugin,
		shortWith(STUDENT_THROWS_TYPE, {
			server: {
				toStudentContent: () => {
					throw new Error("hunter2");
				},
			},
		}),
		shortWith(TALLY_THROWS_TYPE, {
			shared: {
				summarise: () => {
					throw new Error("hunter2");
				},
			},
		}),
	]);
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let app: Express;
	let ada: SignedInInstructor;
	let service: PresenterScreenService;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		const built = createPluginApp({ postgres, registry });
		app = built.app;
		service = createPresenterScreenService(postgres.db, { registry, resultsQueue: built.resultsQueue, log });
		ada = await signIn(app, built.oidc, "Ada");
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	/** A live session of a new collection of Ada's with one short answer question, none on screen. */
	async function started(): Promise<Session> {
		const collection = await request(app).post("/api/collections").set("Cookie", ada.cookie).send({ title: "Week 12" });
		const collectionId = collectionResponseSchema.parse(collection.body).collection.id;
		await createQuestion(app, ada, collectionId, { type: SHORT_TYPE, prompt: "First?", content: { answers: ["Paris"] } });
		const begun = await request(app).post(`/api/collections/${collectionId}/sessions`).set("Cookie", ada.cookie).send({});
		return sessionResponseSchema.parse(begun.body).session;
	}

	/** Stores a question straight into the session's collection and puts it on screen pinned as stored, with `changes` to the session. */
	async function storedOnScreen(
		session: Session,
		{ type, content, prompt }: { type: string; content: unknown; prompt: string },
		changes: Partial<typeof sessions.$inferInsert> = {},
	): Promise<string> {
		const existing = await postgres.db.select({ id: questions.id }).from(questions).where(eq(questions.collectionId, session.collectionId));
		const [{ id }] = await postgres.db
			.insert(questions)
			.values({ collectionId: session.collectionId, type, prompt, content, contentVersion: 2, position: existing.length })
			.returning({ id: questions.id });
		await pinHead(postgres.db, session.id, id);
		await postgres.db.update(questionVersions).set({ contentVersion: 2 }).where(eq(questionVersions.questionId, id));
		await postgres.db
			.update(sessions)
			.set({ currentQuestionId: id, questionClosed: false, answerRevealed: false, resultsShown: false, ...changes })
			.where(eq(sessions.id, session.id));
		return id;
	}

	it("says unreadable for stored content its plugin refuses, as students would see it, and logs the question but never the content", async () => {
		const session = await started();
		const id = await storedOnScreen(session, { type: SHORT_TYPE, content: { answers: "hunter2" }, prompt: "Capital of Peru?" });
		logged.length = 0;

		const screen = await service.screen(session.id, { ownerId: ada.id });

		expect(screen?.question).toMatchObject({ id, view: { kind: "unavailable", reason: "unreadable", prompt: "Capital of Peru?" }, results: null });
		expect(logged.join("\n")).toContain(id);
		expect(logged.join("\n")).not.toContain("hunter2");
	});

	it("says unreadable for stored content its plugin refuses while results are shown, with no results", async () => {
		const session = await started();
		await storedOnScreen(session, { type: SHORT_TYPE, content: { answers: "hunter2" }, prompt: "Capital of Chile?" }, { resultsShown: true });

		const screen = await service.screen(session.id, { ownerId: ada.id });

		expect(screen?.question).toMatchObject({
			resultsShown: true,
			view: { kind: "unavailable", reason: "unreadable", prompt: "Capital of Chile?" },
			results: null,
		});
	});

	it("says unreadable when the plugin throws while preparing the student content, and logs the plugin but never what it threw", async () => {
		const session = await started();
		await storedOnScreen(session, { type: STUDENT_THROWS_TYPE, content: { answers: ["Lima"] }, prompt: "Capital of Peru?" });
		logged.length = 0;

		const screen = await service.screen(session.id, { ownerId: ada.id });

		expect(screen?.question?.view).toEqual({ kind: "unavailable", reason: "unreadable", prompt: "Capital of Peru?" });
		expect(logged.join("\n")).toContain(STUDENT_THROWS_TYPE);
		expect(logged.join("\n")).not.toContain("hunter2");
	});

	it("shows the whole question with no results when the plugin throws while tallying, and logs the plugin but never what it threw", async () => {
		const session = await started();
		await storedOnScreen(session, { type: TALLY_THROWS_TYPE, content: { answers: ["Lima"] }, prompt: "Capital of Peru?" }, { resultsShown: true });
		logged.length = 0;

		const screen = await service.screen(session.id, { ownerId: ada.id });

		expect(screen?.question).toMatchObject({ resultsShown: true, view: { kind: "full" }, results: null });
		expect(logged.join("\n")).toContain(TALLY_THROWS_TYPE);
		expect(logged.join("\n")).not.toContain("hunter2");
	});
});
