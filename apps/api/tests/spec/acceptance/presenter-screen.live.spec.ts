import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Express } from "express";
import request, { type Response } from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { questions, questionVersions, sessions } from "@engageed/db";
import { createQuestionRegistry } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { SHORT_TYPE, shortManifest, shortPlugin } from "@engageed/plugin-sdk/testing";
import { mcqServerPlugin } from "@engageed/plugins";
import {
	collectionResponseSchema,
	currentQuestionResponseSchema,
	errorResponseSchema,
	type PresenterScreen,
	type PresenterScreenQuestion,
	presenterScreenResponseSchema,
	type QuestionEnvelope as Question,
	questionResultsResponseSchema,
	type Session,
	sessionResponseSchema,
} from "@engageed/shared";
import { SESSION_NOT_FOUND } from "../../../src/routes/sessions";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { PARTICIPANT_COOKIE_NAME, participantToken } from "../../support/participants";
import { pinHead } from "../../support/pins";
import { createPluginApp } from "../../support/plugins";
import { loadPresenterScreenSeam, presenterScreenSeamProblems, screensOption } from "../../support/presenter-screen";
import { createQuestion, mcqInput } from "../../support/questions";
import { createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../support/services";

// Acceptance tests for F18 "presenter view", slice screen (criteria 1 to 5
// and 8 to 10 as the API serves them), written from ADR-017 and the shared
// contract before any implementation. GET /api/sessions/:sessionId/screen
// gives the session's owner everything a projector shows, as
// presenterScreenResponseSchema parses it: how to join, and the question on
// screen. While its results are hidden and its answer is not revealed, the
// question comes as students see it, exactly as /me/question gives it;
// once results are shown or the answer revealed, it comes as the version the
// session pinned, with the explanation only after reveal; a type that is not
// installed, needs a newer plugin or whose student content its plugin
// refuses comes with its prompt and why, never a 500. Results come only while
// shown. No student's name or answer is ever on it.
//
// Only Postgres is needed: the results counter is in memory. Skipped when it
// does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("presenter screen acceptance (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

const NOT_SIGNED_IN = "Not signed in.";

/** A plugin no registry here provides. */
const GONE_TYPE = "org.example.gone";
/** The short answer plugin under another id, whose student content leaks its answers and a verdict, which its schema strips. */
const STRIPPED_TYPE = "org.example.short-leaky";
/** The same, whose strict schema refuses what it leaks. */
const REFUSED_TYPE = "org.example.short-leaky-strict";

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

/** The keys of the screen and of its question: exactly the contract's. */
const SCREEN_KEYS = ["collectionTitle", "joinCode", "question", "sessionId", "status", "updatedAt"];
const QUESTION_KEYS = ["answerRevealed", "id", "number", "phase", "responseCount", "results", "resultsShown", "view"];

function expectJsonError(res: Response, status: number, message?: string) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
	if (message !== undefined) {
		expect(res.body.error).toBe(message);
	}
}

/** Status, type and body of a response, for proving two 404s are the same. */
const snapshot = (res: Response) => ({ status: res.status, type: res.type, body: res.text });

/** The screen a 200 answered with, parsed by the contract, with exactly its keys. */
function parsedScreen(res: Response): PresenterScreen {
	expect(res.status, res.text).toBe(200);
	const screen = presenterScreenResponseSchema.strict().parse(res.body).screen;
	expect(Object.keys(res.body.screen).sort()).toEqual(SCREEN_KEYS);
	if (res.body.screen.question !== null) {
		expect(Object.keys(res.body.screen.question).sort()).toEqual(QUESTION_KEYS);
	}
	return screen;
}

/** The screen's question, which must be there. */
function onScreen(screen: PresenterScreen): PresenterScreenQuestion {
	expect(screen.question, "a question on screen").not.toBeNull();
	return screen.question as PresenterScreenQuestion;
}

describe.skipIf(!reachable)("presenter screen acceptance against live Postgres", () => {
	const logged: string[] = [];
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let app: Express;
	let ada: SignedInInstructor;
	let bob: SignedInInstructor;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		const create = await loadPresenterScreenSeam();
		const built = createPluginApp({
			postgres,
			registry: createQuestionRegistry([
				mcqServerPlugin,
				shortPlugin,
				leakyShort(STRIPPED_TYPE, z.object({})),
				leakyShort(REFUSED_TYPE, z.object({}).strict()),
			]),
			log: (message) => logged.push(message),
			sessionsRouter: screensOption(create),
		});
		app = built.app;
		ada = await signIn(app, built.oidc, "Ada");
		bob = await signIn(app, built.oidc, "Bob");
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	const as = (who: SignedInInstructor, method: "get" | "post" | "put", path: string, body?: object) =>
		request(app)[method](path).set("Cookie", who.cookie).set("Content-Type", "application/json").send(body);
	const screenPath = (sessionId: string) => `/api/sessions/${sessionId}/screen`;
	const screenFor = (who: SignedInInstructor, sessionId: string) => request(app).get(screenPath(sessionId)).set("Cookie", who.cookie);
	const screenOf = async (sessionId: string) => parsedScreen(await screenFor(ada, sessionId));

	/** Sends a session change of Ada's and expects 200; the session it answers with. */
	async function changed(method: "post" | "put", path: string, body: object): Promise<Session> {
		const res = await as(ada, method, path, body);
		expect(res.status, res.text).toBe(200);
		return sessionResponseSchema.parse(res.body).session;
	}
	const open = (sessionId: string, questionId: string | null) =>
		changed("put", `/api/sessions/${sessionId}/current-question`, { questionId });
	const close = (sessionId: string, questionId: string) => changed("post", `/api/sessions/${sessionId}/close-question`, { questionId });
	const reveal = (sessionId: string, questionId: string, revealed = true) =>
		changed("put", `/api/sessions/${sessionId}/answer-revealed`, { questionId, revealed });
	const showResults = (sessionId: string, questionId: string, shown = true) =>
		changed("put", `/api/sessions/${sessionId}/results-shown`, { questionId, shown });
	const end = (sessionId: string) => changed("post", `/api/sessions/${sessionId}/end`, {});

	async function newCollection(title = "Week 12"): Promise<string> {
		const res = await as(ada, "post", "/api/collections", { title });
		expect(res.status, res.text).toBe(201);
		return collectionResponseSchema.parse(res.body).collection.id;
	}

	async function start(collectionId: string): Promise<Session> {
		const res = await as(ada, "post", `/api/collections/${collectionId}/sessions`, {});
		expect(res.status, res.text).toBe(201);
		return sessionResponseSchema.parse(res.body).session;
	}

	/** A marker no test sends anywhere but in the question's explanation. */
	const explanationOf = (prompt: string) => `Because-${randomBytes(4).toString("hex")}: ${prompt}`;

	/** An MCQ body of three options, the first correct, with an explanation. */
	const mcqWithExplanation = (prompt: string) => ({ ...mcqInput(prompt, 3), explanation: explanationOf(prompt) });

	/**
	 * A live session of a new collection of Ada's with the given questions (MCQs
	 * with explanations by default), the first on screen unless `openFirst` is false.
	 */
	async function started({
		bodies = [mcqWithExplanation("Which is a vector?"), mcqWithExplanation("Which is a scalar?")],
		openFirst = true,
		title = "Week 12",
	}: { bodies?: object[]; openFirst?: boolean; title?: string } = {}) {
		const collectionId = await newCollection(title);
		const made: Question[] = [];
		for (const body of bodies) {
			made.push(await createQuestion(app, ada, collectionId, body));
		}
		let session = await start(collectionId);
		if (openFirst) {
			session = await open(session.id, made[0].id);
		}
		return { collectionId, questions: made, session };
	}

	/** Joins as `name`; the cookie to send. */
	async function joined(session: Pick<Session, "joinCode">, name = "Sam"): Promise<string> {
		const res = await request(app).post("/api/participants").send({ joinCode: session.joinCode, displayName: name });
		expect(res.status, res.text).toBe(201);
		return `${PARTICIPANT_COOKIE_NAME}=${participantToken(res)}`;
	}

	async function answered(cookie: string, questionId: string, answer: object): Promise<void> {
		const res = await request(app).put("/api/participants/me/response").set("Cookie", cookie).send({ questionId, answer });
		expect(res.status, res.text).toBe(200);
	}

	/** An MCQ answer choosing the option at `index`. */
	const choosing = (question: Question, index: number) => ({
		type: question.type,
		optionIds: [(question.content as { options: { id: string }[] }).options[index].id],
	});

	/** The question on screen as a student's /me/question gives it. */
	async function studentsQuestion(cookie: string) {
		const res = await request(app).get("/api/participants/me/question").set("Cookie", cookie);
		expect(res.status, res.text).toBe(200);
		return currentQuestionResponseSchema.parse(res.body).question;
	}

	/** The instructor's results route for the question: its results and the question as the session showed it. */
	async function resultsOf(sessionId: string, questionId: string) {
		const res = await as(ada, "get", `/api/sessions/${sessionId}/questions/${questionId}/results`);
		expect(res.status, res.text).toBe(200);
		return questionResultsResponseSchema.parse(res.body);
	}

	/** Stores a question straight into the collection, as an older or newer replica might have, and puts it on screen pinned as stored. */
	async function storedOnScreen(
		session: Session,
		{ type, contentVersion, content, prompt }: { type: string; contentVersion: number; content: unknown; prompt: string },
		changes: Partial<typeof sessions.$inferInsert> = {},
	): Promise<string> {
		const existing = await postgres.db.select({ id: questions.id }).from(questions).where(eq(questions.collectionId, session.collectionId));
		const [{ id }] = await postgres.db
			.insert(questions)
			.values({ collectionId: session.collectionId, type, prompt, content, contentVersion, position: existing.length })
			.returning({ id: questions.id });
		await pinHead(postgres.db, session.id, id);
		await postgres.db.update(questionVersions).set({ contentVersion }).where(eq(questionVersions.questionId, id));
		await postgres.db
			.update(sessions)
			.set({ currentQuestionId: id, questionClosed: false, answerRevealed: false, resultsShown: false, ...changes })
			.where(eq(sessions.id, session.id));
		return id;
	}

	it("loads the screen service from src/services/presenter-screen.ts", () => {
		expect(presenterScreenSeamProblems()).toEqual([]);
	});

	describe("criterion 1: how to join, with no question on screen", () => {
		it("answers 200 { screen } with the session's id, status, join code, collection title and updatedAt, and no question before one opens", async () => {
			const { session } = await started({ openFirst: false, title: "Forces and motion" });

			const screen = await screenOf(session.id);

			expect(screen).toEqual({
				sessionId: session.id,
				status: "live",
				joinCode: session.joinCode,
				collectionTitle: "Forces and motion",
				updatedAt: session.updatedAt,
				question: null,
			});
		});

		it("shows no question again once the screen is cleared, with the cleared session's updatedAt", async () => {
			const { session } = await started();

			const cleared = await open(session.id, null);

			expect(await screenOf(session.id)).toMatchObject({ status: "live", updatedAt: cleared.updatedAt, question: null });
		});

		it("shows no question once the session has ended, whatever was on screen, with status ended", async () => {
			const { questions: made, session } = await started();
			await showResults(session.id, made[0].id);

			const ended = await end(session.id);

			expect(await screenOf(session.id)).toEqual({
				sessionId: session.id,
				status: "ended",
				joinCode: session.joinCode,
				collectionTitle: "Week 12",
				updatedAt: ended.updatedAt,
				question: null,
			});
		});

		it("answers with Cache-Control: no-store", async () => {
			const { session } = await started();

			const res = await screenFor(ada, session.id);

			expect(res.status, res.text).toBe(200);
			expect(res.headers["cache-control"]).toBe("no-store");
		});
	});

	describe("criterion 2 and 10: the question on screen as students see it", () => {
		it("shows the open question exactly as /me/question gives it to a student, with nothing revealed, no results and no explanation", async () => {
			const { questions: made, session } = await started();
			const sam = await joined(session);

			const res = await screenFor(ada, session.id);
			const screen = parsedScreen(res);

			expect(screen.updatedAt).toBe(session.updatedAt);
			expect(onScreen(screen)).toEqual({
				id: made[0].id,
				number: 1,
				phase: "open",
				answerRevealed: false,
				resultsShown: false,
				responseCount: 0,
				view: { kind: "student", question: await studentsQuestion(sam) },
				results: null,
			});
			expect(res.text).not.toContain(made[0].explanation);
			expect(res.text).not.toContain('"correct"');
		});

		it("shows a closed question still as students see it while its answer is hidden and its results are not", async () => {
			const { questions: made, session } = await started();
			const sam = await joined(session);

			const closed = await close(session.id, made[0].id);
			const res = await screenFor(ada, session.id);
			const screen = parsedScreen(res);

			expect(screen.updatedAt).toBe(closed.updatedAt);
			expect(onScreen(screen)).toMatchObject({
				phase: "closed",
				answerRevealed: false,
				resultsShown: false,
				view: { kind: "student", question: await studentsQuestion(sam) },
				results: null,
			});
			expect(res.text).not.toContain(made[0].explanation);
		});

		it("numbers the question by its place in the collection now, from 1", async () => {
			const { collectionId, questions: made, session } = await started({
				bodies: ["First?", "Second?", "Third?"].map((prompt) => mcqWithExplanation(prompt)),
				openFirst: false,
			});
			await open(session.id, made[2].id);
			expect(onScreen(await screenOf(session.id))).toMatchObject({ id: made[2].id, number: 3 });

			const reordered = await as(ada, "put", `/api/collections/${collectionId}/questions/order`, {
				questionIds: [made[2].id, made[0].id, made[1].id],
			});
			expect(reordered.status, reordered.text).toBe(200);

			expect(onScreen(await screenOf(session.id))).toMatchObject({ id: made[2].id, number: 1 });
		});

		it("sends only what the type's studentContent schema lists, as /me/question does", async () => {
			const { session } = await started({
				bodies: [{ type: STRIPPED_TYPE, prompt: "What is the capital of France?", content: { answers: ["Paris"] } }],
			});
			const sam = await joined(session);

			const res = await screenFor(ada, session.id);
			const question = onScreen(parsedScreen(res));

			expect(question.view).toEqual({ kind: "student", question: await studentsQuestion(sam) });
			expect(question.view).toMatchObject({ question: { type: STRIPPED_TYPE, content: {} } });
			expect(res.text).not.toContain("Paris");
			expect(res.text).not.toContain('"correct"');
		});

		it("counts the students who answered in this session, once each however often they answer, open or closed", async () => {
			const { questions: made, session } = await started();
			const sam = await joined(session, "Sam");
			const lee = await joined(session, "Lee");
			await joined(session, "Kim");

			await answered(sam, made[0].id, choosing(made[0], 0));
			expect(onScreen(await screenOf(session.id)).responseCount).toBe(1);

			await answered(lee, made[0].id, choosing(made[0], 1));
			await answered(sam, made[0].id, choosing(made[0], 2));
			expect(onScreen(await screenOf(session.id)).responseCount).toBe(2);

			await close(session.id, made[0].id);
			expect(onScreen(await screenOf(session.id))).toMatchObject({ phase: "closed", responseCount: 2 });
		});

		it("counts only this session's answers: the same question in a later session starts from none", async () => {
			const { collectionId, questions: made, session } = await started();
			await answered(await joined(session, "Sam"), made[0].id, choosing(made[0], 0));
			expect(onScreen(await screenOf(session.id)).responseCount).toBe(1);
			await end(session.id);

			const later = await start(collectionId);
			await open(later.id, made[0].id);

			expect(onScreen(await screenOf(later.id))).toMatchObject({ id: made[0].id, responseCount: 0 });
		});
	});

	describe("criterion 3: results shown on the projector", () => {
		it("shows the whole pinned question with its explanation empty, and the results as the results route gives them", async () => {
			const { questions: made, session } = await started();
			await answered(await joined(session, "Sam"), made[0].id, choosing(made[0], 0));
			await answered(await joined(session, "Lee"), made[0].id, choosing(made[0], 1));

			const showing = await showResults(session.id, made[0].id);
			const res = await screenFor(ada, session.id);
			const screen = parsedScreen(res);
			const route = await resultsOf(session.id, made[0].id);

			expect(screen.updatedAt).toBe(showing.updatedAt);
			const question = onScreen(screen);
			expect(question).toMatchObject({ id: made[0].id, phase: "open", answerRevealed: false, resultsShown: true, responseCount: 2 });
			expect(question.view.kind).toBe("full");
			expect(question.view).toMatchObject({
				question: { id: made[0].id, type: made[0].type, prompt: made[0].prompt, content: route.question.content, explanation: "" },
			});
			expect(question.results).toEqual(route.results);
			expect(question.results).toMatchObject({ responseCount: 2 });
			expect(res.text).not.toContain(made[0].explanation);
		});

		it("goes back to the student view with no results when they are hidden again", async () => {
			const { questions: made, session } = await started();
			const sam = await joined(session);
			await showResults(session.id, made[0].id);

			await showResults(session.id, made[0].id, false);

			expect(onScreen(await screenOf(session.id))).toMatchObject({
				resultsShown: false,
				view: { kind: "student", question: await studentsQuestion(sam) },
				results: null,
			});
		});

		it("shows the next question as students see it, with no results, when it replaces one whose results were shown", async () => {
			const { questions: made, session } = await started();
			const sam = await joined(session);
			await showResults(session.id, made[0].id);

			await open(session.id, made[1].id);

			expect(onScreen(await screenOf(session.id))).toMatchObject({
				id: made[1].id,
				number: 2,
				resultsShown: false,
				view: { kind: "student", question: await studentsQuestion(sam) },
				results: null,
			});
		});
	});

	describe("criterion 4: after reveal", () => {
		it("shows the whole question with its explanation and the results while they are shown", async () => {
			const { questions: made, session } = await started();
			await answered(await joined(session), made[0].id, choosing(made[0], 0));
			await showResults(session.id, made[0].id);
			await close(session.id, made[0].id);

			const revealed = await reveal(session.id, made[0].id);
			const screen = await screenOf(session.id);

			expect(screen.updatedAt).toBe(revealed.updatedAt);
			const question = onScreen(screen);
			expect(question).toMatchObject({ phase: "closed", answerRevealed: true, resultsShown: true, responseCount: 1 });
			expect(question.view).toMatchObject({
				kind: "full",
				question: { id: made[0].id, prompt: made[0].prompt, content: made[0].content, explanation: made[0].explanation },
			});
			expect(question.results).toEqual((await resultsOf(session.id, made[0].id)).results);
		});

		it("shows the whole question with its explanation and no results while they are hidden", async () => {
			const { questions: made, session } = await started();
			await close(session.id, made[0].id);

			await reveal(session.id, made[0].id);
			const question = onScreen(await screenOf(session.id));

			expect(question).toMatchObject({ phase: "closed", answerRevealed: true, resultsShown: false, results: null });
			expect(question.view).toMatchObject({
				kind: "full",
				question: { id: made[0].id, content: made[0].content, explanation: made[0].explanation },
			});
		});

		it("goes back to the student view when the answer is hidden again with results hidden", async () => {
			const { questions: made, session } = await started();
			const sam = await joined(session);
			await close(session.id, made[0].id);
			await reveal(session.id, made[0].id);

			await reveal(session.id, made[0].id, false);
			const res = await screenFor(ada, session.id);

			expect(onScreen(parsedScreen(res))).toMatchObject({
				answerRevealed: false,
				view: { kind: "student", question: await studentsQuestion(sam) },
			});
			expect(res.text).not.toContain(made[0].explanation);
		});
	});

	describe("the version the session pinned, never the head", () => {
		it("shows what the session pinned in every view after the head is edited", async () => {
			const { questions: made, session } = await started();
			const sam = await joined(session);
			const pinned = made[0];
			const before = await studentsQuestion(sam);
			const editedOptions = (pinned.content as { options: { id: string; text: string; correct: boolean }[] }).options.map((option) => ({
				...option,
				text: `Edited ${option.text}`,
				correct: !option.correct,
			}));
			await postgres.db
				.update(questions)
				.set({ prompt: "Edited prompt?", explanation: "Edited explanation", content: { ...(pinned.content as object), options: editedOptions } })
				.where(eq(questions.id, pinned.id));

			const studentRes = await screenFor(ada, session.id);
			expect(onScreen(parsedScreen(studentRes)).view).toEqual({ kind: "student", question: before });
			expect(studentRes.text).not.toContain("Edited");

			await showResults(session.id, pinned.id);
			const shownRes = await screenFor(ada, session.id);
			expect(onScreen(parsedScreen(shownRes)).view).toMatchObject({
				kind: "full",
				question: { prompt: pinned.prompt, content: pinned.content, explanation: "" },
			});
			expect(shownRes.text).not.toContain("Edited");

			await close(session.id, pinned.id);
			await reveal(session.id, pinned.id);
			const revealedRes = await screenFor(ada, session.id);
			expect(onScreen(parsedScreen(revealedRes)).view).toMatchObject({
				kind: "full",
				question: { prompt: pinned.prompt, content: pinned.content, explanation: pinned.explanation },
			});
			expect(revealedRes.text).not.toContain("Edited");
		});
	});

	describe("a question the projector cannot show: its prompt and why, never a 500", () => {
		it("says notInstalled for a type no plugin provides, with no results even while they are shown", async () => {
			const { session } = await started({ openFirst: false });
			const id = await storedOnScreen(
				session,
				{ type: GONE_TYPE, contentVersion: 1, content: { secret: "hunter2" }, prompt: "A question of a removed type?" },
				{ resultsShown: true },
			);

			const res = await screenFor(ada, session.id);
			const question = onScreen(parsedScreen(res));

			expect(question).toMatchObject({ id, number: 3, resultsShown: true, results: null });
			expect(question.view).toEqual({ kind: "unavailable", reason: "notInstalled", prompt: "A question of a removed type?" });
			expect(res.text).not.toContain("hunter2");
		});

		it("says needsNewerPlugin for content stored by a newer version of its plugin, with no results even while they are shown", async () => {
			const { session } = await started({ openFirst: false });
			const id = await storedOnScreen(
				session,
				{ type: SHORT_TYPE, contentVersion: 3, content: { accepted: [{ words: "hunter2" }] }, prompt: "Capital of France?" },
				{ resultsShown: true },
			);

			const res = await screenFor(ada, session.id);
			const question = onScreen(parsedScreen(res));

			expect(question).toMatchObject({ id, resultsShown: true, results: null });
			expect(question.view).toEqual({ kind: "unavailable", reason: "needsNewerPlugin", prompt: "Capital of France?" });
			expect(res.text).not.toContain("hunter2");
		});

		it("says needsNewerPlugin while the student view is due, too", async () => {
			const { session } = await started({ openFirst: false });
			await storedOnScreen(session, {
				type: SHORT_TYPE,
				contentVersion: 3,
				content: { accepted: [{ words: "hunter2" }] },
				prompt: "Capital of Spain?",
			});

			const question = onScreen(await screenOf(session.id));

			expect(question.view).toEqual({ kind: "unavailable", reason: "needsNewerPlugin", prompt: "Capital of Spain?" });
			expect(question.results).toBeNull();
		});

		it("says unreadable when the plugin's studentContent schema refuses what it gives, and logs the plugin but never the content", async () => {
			const { questions: made, session } = await started({
				bodies: [{ type: REFUSED_TYPE, prompt: "What is the capital of France?", content: { answers: ["Paris"] } }],
			});
			logged.length = 0;

			const res = await screenFor(ada, session.id);
			const question = onScreen(parsedScreen(res));

			expect(question).toMatchObject({ id: made[0].id, results: null });
			expect(question.view).toEqual({ kind: "unavailable", reason: "unreadable", prompt: "What is the capital of France?" });
			expect(res.text).not.toContain("Paris");
			expect(logged.join("\n")).toContain(REFUSED_TYPE);
			expect(logged.join("\n")).not.toContain("Paris");
		});
	});

	describe("criterion 9: no student data on the projector", () => {
		it("never carries a student's display name in any view, nor an answer they typed while results are hidden", async () => {
			const { questions: made, session } = await started({
				bodies: [{ type: SHORT_TYPE, prompt: "Name a capital.", content: { answers: ["Paris"] } }],
			});
			const names = ["Quentin", "Zebedee"].map((name) => `${name}-${randomBytes(4).toString("hex")}`);
			const typed = `Zanzibar${randomBytes(4).toString("hex")}`;
			const cookies = [];
			for (const name of names) {
				cookies.push(await joined(session, name));
			}
			await answered(cookies[0], made[0].id, { type: SHORT_TYPE, text: typed });
			await answered(cookies[1], made[0].id, { type: SHORT_TYPE, text: "Paris" });

			const texts: string[] = [];
			const hidden = await screenFor(ada, session.id);
			expect(onScreen(parsedScreen(hidden)).responseCount).toBe(2);
			expect(hidden.text).not.toContain(typed);
			texts.push(hidden.text);
			await showResults(session.id, made[0].id);
			texts.push((await screenFor(ada, session.id)).text);
			await close(session.id, made[0].id);
			await reveal(session.id, made[0].id);
			texts.push((await screenFor(ada, session.id)).text);
			await showResults(session.id, made[0].id, false);
			texts.push((await screenFor(ada, session.id)).text);

			for (const text of texts) {
				for (const name of names) {
					expect(text).not.toContain(name);
				}
			}
		});
	});

	describe("criterion 8: only the owner reads the screen", () => {
		it("gives B the missing-session 404 for A's session, identical to an unknown or malformed one, live or ended, and A's screen is unchanged", async () => {
			const live = await started({ title: "Open" });
			const blank = await started({ openFirst: false, title: "Blank" });
			const finished = await started({ title: "Finished" });
			await end(finished.session.id);
			const before = await Promise.all([live, blank, finished].map(({ session }) => screenOf(session.id)));

			const unknown = await screenFor(bob, randomUUID());
			const malformed = await screenFor(bob, "abc");
			expectJsonError(unknown, 404, SESSION_NOT_FOUND);
			expect(snapshot(malformed)).toEqual(snapshot(unknown));
			for (const { session } of [live, blank, finished]) {
				const theirs = await screenFor(bob, session.id);
				expectJsonError(theirs, 404, SESSION_NOT_FOUND);
				expect(snapshot(theirs)).toEqual(snapshot(unknown));
			}

			const after = await Promise.all([live, blank, finished].map(({ session }) => screenOf(session.id)));
			expect(after).toEqual(before);
		});

		it("answers 401 'Not signed in.' signed out and to a participant's cookie, while the owner's own request succeeds", async () => {
			const { session } = await started();
			const sam = await joined(session);

			const signedOut = await request(app).get(screenPath(session.id));
			const asParticipant = await request(app).get(screenPath(session.id)).set("Cookie", sam);

			expectJsonError(signedOut, 401, NOT_SIGNED_IN);
			expectJsonError(asParticipant, 401, NOT_SIGNED_IN);
			// The refusals above are the guard's, not a missing route's: the owner's own request goes through.
			expect(onScreen(await screenOf(session.id)).id).toBe(session.currentQuestionId);
		});
	});
});
