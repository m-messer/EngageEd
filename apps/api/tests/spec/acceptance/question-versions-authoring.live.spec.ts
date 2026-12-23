import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Response } from "supertest";
import type { Redis } from "ioredis";
import { z } from "zod";
import { asc, eq } from "drizzle-orm";
import { collectionResponseSchema, errorResponseSchema, participantSessionResponseSchema, type QuestionEnvelope as Question, questionListResponseSchema, questionResponseSchema, sessionPinSchema, type SessionPin, sessionSchema, type Session } from "@engageed/shared";
import { type McqQuestion } from "@engageed/plugin-mcq";
import { questions as questionsTable, questionVersions, responses, sessionQuestions, sessions } from "@engageed/db";
import { QUESTION_NOT_FOUND, QUESTION_OPEN_NO_DELETE, QUESTION_OPEN_NO_EDIT, QUESTIONS_CHANGED } from "../../../src/routes/questions";
import { COLLECTION_HAS_NO_QUESTIONS, SESSION_NOT_FOUND } from "../../../src/routes/sessions";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createFakeOidc } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { http, loadLiveSessionSeams, type LiveSessionSeams, type Replica, startReplica } from "../../support/live-sessions";
import {
	loadParticipantSeams,
	PARTICIPANT_COOKIE_NAME,
	type ParticipantSeams,
	participantToken,
	TEST_PARTICIPANT_TOKEN,
} from "../../support/participants";
import { createQuestion, mcqInput } from "../../support/questions";
import { createRecordingJobQueue, loadResponseSeams, type ResponseSeams, TEST_RESPONSE_LIMITS } from "../../support/responses";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F10 "question versions", api-authoring slice
// (criteria 6 and 7, the authoring half of 8, and the session pins route
// the session page needs for criterion 9), written from the acceptance
// criteria, ADR-010 and the shared contract before any implementation. Two
// API replicas share a throwaway Postgres database and Valkey, as two API
// containers would. A hidden question is the row with questions.deleted_at
// set (ADR-010); the tests read that column, the versions, the pins and the
// responses directly. Skipped when Postgres or Valkey does not answer,
// unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("question versions authoring acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const BATCH_MS = 150;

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

/** The pins body, strict at every level, so an extra field fails. */
const strictPinsResponse = z.object({ pins: z.array(sessionPinSchema.strict()) }).strict();

/** An MCQ request body with three options by default, the first correct. */
const mcq = (prompt: string, count = 3) => mcqInput(prompt, count);

/** The prompt and content of a question as a student sees it, without `correct`. */
const studentView = (question: Pick<McqQuestion, "id" | "prompt" | "content">) => ({
	id: question.id,
	type: "io.github.m-messer.engageed.mcq",
	prompt: question.prompt,
	content: {
		allowMultiple: question.content.allowMultiple,
		options: question.content.options.map(({ id, text }) => ({ id, text })),
	},
});

/** Zero counts, or the given ones, for each option of `question` in display order. */
const tally = (question: Pick<McqQuestion, "content">, counts: number[] = []) =>
	question.content.options.map((option, index) => ({ optionId: option.id, count: counts[index] ?? 0 }));

/** Pins in question id order, so a comparison does not depend on the order the route lists them in. */
const byQuestionId = (pins: SessionPin[]) => [...pins].sort((left, right) => left.questionId.localeCompare(right.questionId));

describe.skipIf(!reachable)("question versions authoring acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance-versions-authoring:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const sessionIds: string[] = [];
	const oidc = createFakeOidc();
	const jobs = createRecordingJobQueue();
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let liveSeams: LiveSessionSeams;
	let participantSeams: ParticipantSeams;
	let responseSeams: ResponseSeams;
	let redis: Redis;
	let one: Replica;
	let two: Replica;

	/** One API replica as src/index.ts builds it, answering and tallying. */
	const replica = async () => {
		const connection = createRequestRedisConnection(redisUrl, "acceptance-versions-authoring");
		connections.push(connection);
		const responses = responseSeams.createResponseStore(postgres.db);
		const resultsQueue = responseSeams.createResultsQueue(connection, jobs, { batchMs: BATCH_MS });
		const router = participantSeams.createParticipantsRouter({
			participants: participantSeams.createParticipantStore(postgres.db),
			limiter: createRedisRateLimiter(connection),
			limits: { joinMaxPerIp: 1000, joinWindowSeconds: 300, ...TEST_RESPONSE_LIMITS },
			participantToken: TEST_PARTICIPANT_TOKEN,
			cookie: { secure: false },
			keyPrefix,
			responses,
			resultsQueue,
		});
		const startedReplica = await startReplica({
			postgres,
			redisUrl,
			keyPrefix,
			oidc,
			seams: liveSeams,
			connections,
			routers: [{ path: "/api/participants", router }],
			results: { responses, resultsQueue },
		});
		replicas.push(startedReplica);
		return startedReplica;
	};

	beforeAll(async () => {
		liveSeams = await loadLiveSessionSeams();
		participantSeams = await loadParticipantSeams();
		responseSeams = await loadResponseSeams();
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = createRequestRedisConnection(redisUrl, "acceptance-versions-authoring-check");
		connections.push(redis);
		one = await replica();
		two = await replica();
	});

	afterAll(async () => {
		await Promise.all(replicas.map((running) => running.close()));
		const keys = [
			...(await redis.keys(`${keyPrefix}*`)),
			...(await Promise.all(sessionIds.map((sessionId) => redis.keys(`engageed:results:${sessionId}:*`)))).flat(),
		];
		if (keys.length > 0) {
			await redis.del(...keys);
		}
		await Promise.all(connections.map((connection) => connection.quit().catch(() => undefined)));
		await postgres?.close();
		await database?.drop();
	});

	/** The stored head of a question, hidden or not; undefined once the row is gone. */
	const headRow = async (questionId: string) => {
		const rows = await postgres.db
			.select({
				id: questionsTable.id,
				position: questionsTable.position,
				prompt: questionsTable.prompt,
				content: questionsTable.content,
				updated_at: questionsTable.updatedAt,
				deleted_at: questionsTable.deletedAt,
			})
			.from(questionsTable)
			.where(eq(questionsTable.id, questionId));
		return rows[0];
	};

	/** Every version of a question, oldest first. */
	const versionsOf = (questionId: string) =>
		postgres.db
			.select({
				id: questionVersions.id,
				number: questionVersions.number,
				prompt: questionVersions.prompt,
				content: questionVersions.content,
			})
			.from(questionVersions)
			.where(eq(questionVersions.questionId, questionId))
			.orderBy(asc(questionVersions.number));

	/** Every pin of a question, in any session. */
	const pinsOfQuestion = (questionId: string) =>
		postgres.db
			.select({ session_id: sessionQuestions.sessionId, question_version_id: sessionQuestions.questionVersionId })
			.from(sessionQuestions)
			.where(eq(sessionQuestions.questionId, questionId))
			.orderBy(asc(sessionQuestions.sessionId));

	/** Every stored answer to a question, in any session. */
	const responsesOfQuestion = (questionId: string) =>
		postgres.db
			.select({
				id: responses.id,
				session_id: responses.sessionId,
				participant_id: responses.participantId,
				question_version_id: responses.questionVersionId,
				answer: responses.answer,
			})
			.from(responses)
			.where(eq(responses.questionId, questionId))
			.orderBy(asc(responses.id));

	/** The question a session has open, as its row holds it. */
	const currentQuestionIdOf = (sessionId: string) =>
		postgres.db
			.select({ current_question_id: sessions.currentQuestionId })
			.from(sessions)
			.where(eq(sessions.id, sessionId));

	/** Everything stored about a question: its head, versions, pins and answers. */
	const everythingAbout = async (questionId: string) => ({
		head: await headRow(questionId),
		versions: await versionsOf(questionId),
		pins: await pinsOfQuestion(questionId),
		responses: await responsesOfQuestion(questionId),
	});

	const setCurrent = (target: Replica, sessionId: string, who: SignedInInstructor, questionId: string | null) =>
		http(target).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });
	const end = (target: Replica, sessionId: string, who: SignedInInstructor) =>
		http(target).post(`/api/sessions/${sessionId}/end`).set("Cookie", who.cookie).send({});
	const currentQuestion = (target: Replica, cookie: string) =>
		http(target).get("/api/participants/me/question").set("Cookie", cookie);
	const respond = (target: Replica, cookie: string, body: unknown) =>
		http(target).put("/api/participants/me/response").set("Cookie", cookie).send(body as object);
	const results = (target: Replica, who: SignedInInstructor, sessionId: string, questionId: string) =>
		http(target).get(`/api/sessions/${sessionId}/questions/${questionId}/results`).set("Cookie", who.cookie);
	const readQuestion = (target: Replica, who: SignedInInstructor, collectionId: string, questionId: string) =>
		http(target).get(`/api/collections/${collectionId}/questions/${questionId}`).set("Cookie", who.cookie);
	const replaceQuestion = (target: Replica, who: SignedInInstructor, collectionId: string, questionId: string, body: object) =>
		http(target).put(`/api/collections/${collectionId}/questions/${questionId}`).set("Cookie", who.cookie).send(body);
	const deleteQuestion = (target: Replica, who: SignedInInstructor, collectionId: string, questionId: string) =>
		http(target).delete(`/api/collections/${collectionId}/questions/${questionId}`).set("Cookie", who.cookie).send({});
	const reorder = (target: Replica, who: SignedInInstructor, collectionId: string, questionIds: string[]) =>
		http(target).put(`/api/collections/${collectionId}/questions/order`).set("Cookie", who.cookie).send({ questionIds });
	const pinsRequest = (target: Replica, who: SignedInInstructor | undefined, sessionId: string) => {
		const pending = http(target).get(`/api/sessions/${sessionId}/pins`);
		return who ? pending.set("Cookie", who.cookie) : pending;
	};

	const instructor = (name: string) => signIn(one.app, oidc, name);

	/** The collection's visible questions as its owner lists them. */
	async function listed(target: Replica, who: SignedInInstructor, collectionId: string) {
		const res = await http(target).get(`/api/collections/${collectionId}/questions`).set("Cookie", who.cookie);
		expect(res.status, res.text).toBe(200);
		return questionListResponseSchema.parse(res.body).questions;
	}

	/** The session's pins as its owner reads them, checked against the strict contract. */
	async function pinsOf(target: Replica, who: SignedInInstructor, sessionId: string) {
		const res = await pinsRequest(target, who, sessionId);
		expect(res.status, res.text).toBe(200);
		return byQuestionId(strictPinsResponse.parse(res.body).pins);
	}

	/** A new session of `collectionId`, which must have none live. */
	async function startSession(who: SignedInInstructor, collectionId: string) {
		const res = await http(one).post(`/api/collections/${collectionId}/sessions`).set("Cookie", who.cookie).send({});
		expect(res.status, res.text).toBe(201);
		const session: Session = sessionSchema.parse(res.body.session);
		sessionIds.push(session.id);
		return session;
	}

	/** A live session of a new collection of `who`'s with these MCQs, the first open unless `open` is false. */
	async function started(
		who: SignedInInstructor,
		inputs: object[] = [mcq("Which is a vector?")],
		{ open = true, title = "Week 9" }: { open?: boolean; title?: string } = {},
	) {
		const res = await http(one).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201);
		const collection = collectionResponseSchema.parse(res.body).collection;
		const questions: McqQuestion[] = [];
		for (const input of inputs) {
			questions.push((await createQuestion(one.app, who, collection.id, input)) as Question as McqQuestion);
		}
		const session = await startSession(who, collection.id);
		if (open) {
			const opened = await setCurrent(one, session.id, who, questions[0].id);
			expect(opened.status, opened.text).toBe(200);
		}
		return { collection, questions, session };
	}

	/** Joins `session` as `name`; the participant and the cookie to send. */
	async function joined(session: Session, name = "Sam") {
		const res = await http(one).post("/api/participants").send({ joinCode: session.joinCode, displayName: name });
		expect(res.status, res.text).toBe(201);
		const token = participantToken(res);
		expect(token).toBeDefined();
		return {
			participant: participantSessionResponseSchema.parse(res.body).participant,
			cookie: `${PARTICIPANT_COOKIE_NAME}=${token}`,
		};
	}

	/** The body of answering `question` with the options at `indexes`. */
	const answer = (question: Pick<McqQuestion, "id" | "content">, ...indexes: number[]) => ({
		questionId: question.id,
		answer: { type: "io.github.m-messer.engageed.mcq" as const, optionIds: indexes.map((index) => question.content.options[index].id) },
	});

	/** Answers the open `question` as the participant, which must succeed. */
	async function answered(target: Replica, cookie: string, question: McqQuestion, ...indexes: number[]) {
		const res = await respond(target, cookie, answer(question, ...indexes));
		expect(res.status, res.text).toBe(200);
	}

	/**
	 * The edit body these tests send for a three-option question: a new prompt,
	 * the second option's text changed, the third option removed and a new one
	 * added in its place.
	 */
	const editBody = (question: McqQuestion) => {
		const [first, second] = question.content.options;
		return {
			type: "io.github.m-messer.engageed.mcq",
			prompt: `${question.prompt} (edited)`,
			content: {
				allowMultiple: question.content.allowMultiple,
				options: [
					{ id: first.id, text: first.text, correct: first.correct },
					{ id: second.id, text: `${second.text} (edited)`, correct: second.correct },
					{ text: "A new option", correct: false },
				],
			},
		};
	};

	/** Edits `question` through PUT and expects the edit to be taken. */
	async function edited(target: Replica, who: SignedInInstructor, question: McqQuestion): Promise<McqQuestion> {
		const res = await replaceQuestion(target, who, question.collectionId, question.id, editBody(question));
		expect(res.status, res.text).toBe(200);
		return questionResponseSchema.parse(res.body).question as McqQuestion;
	}

	/** Deletes `question` through DELETE and expects 204. */
	async function deleted(target: Replica, who: SignedInInstructor, question: Pick<Question, "collectionId" | "id">) {
		const res = await deleteQuestion(target, who, question.collectionId, question.id);
		expect(res.status, res.text).toBe(204);
	}

	describe("criterion 6: a question with responses can be edited; it is locked only while on screen", () => {
		it("answers 200 to editing an answered question of an ended session and changes the head, leaving the session's version, answers and results alone", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 2);
			expect((await end(one, session.id, ada)).status).toBe(200);
			const resultsBefore = await results(one, ada, session.id, questions[0].id);
			expect(resultsBefore.status, resultsBefore.text).toBe(200);
			const storedBefore = {
				versions: await versionsOf(questions[0].id),
				pins: await pinsOfQuestion(questions[0].id),
				responses: await responsesOfQuestion(questions[0].id),
			};

			const res = await replaceQuestion(two, ada, questions[0].collectionId, questions[0].id, editBody(questions[0]));

			expect(res.status, res.text).toBe(200);
			const head = questionResponseSchema.parse(res.body).question as McqQuestion;
			expect(head).toMatchObject({ id: questions[0].id, prompt: `${questions[0].prompt} (edited)`, hasResponses: true, inUse: false });
			expect(head.content.options.map((option) => option.text)).toEqual([
				questions[0].content.options[0].text,
				`${questions[0].content.options[1].text} (edited)`,
				"A new option",
			]);
			const reread = await readQuestion(one, ada, questions[0].collectionId, questions[0].id);
			expect(questionResponseSchema.parse(reread.body).question).toEqual(head);
			expect({
				versions: await versionsOf(questions[0].id),
				pins: await pinsOfQuestion(questions[0].id),
				responses: await responsesOfQuestion(questions[0].id),
			}).toEqual(storedBefore);
			const resultsAfter = await results(two, ada, session.id, questions[0].id);
			expect(resultsAfter.status, resultsAfter.text).toBe(200);
			expect(resultsAfter.body).toEqual(resultsBefore.body);
			expect(resultsAfter.body.results).toMatchObject({ responseCount: 1, options: tally(questions[0], [0, 0, 1]) });
		});

		it("shows the edit to the next session's students while the earlier session's results keep the old options", async () => {
			const ada = await instructor("Ada");
			const { session: first, questions, collection } = await started(ada);
			const sam = await joined(first, "Sam");
			await answered(one, sam.cookie, questions[0], 2);
			expect((await end(one, first.id, ada)).status).toBe(200);

			const head = await edited(one, ada, questions[0]);
			const second = await startSession(ada, collection.id);
			expect((await setCurrent(two, second.id, ada, questions[0].id)).status).toBe(200);
			const lee = await joined(second, "Lee");

			expect((await currentQuestion(one, lee.cookie)).body).toEqual({
				question: studentView(head),
				phase: "open",
				answer: null,
				feedback: null,
			});
			const firstResults = await results(two, ada, first.id, questions[0].id);
			expect(firstResults.body.results).toMatchObject({ responseCount: 1, options: tally(questions[0], [0, 0, 1]) });
		});

		it("answers 200 to editing an answered question closed in a live session, and a reopen keeps showing its students the version they answered", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 2);
			expect((await setCurrent(one, session.id, ada, questions[1].id)).status).toBe(200);

			const head = await edited(two, ada, questions[0]);
			expect((await setCurrent(two, session.id, ada, questions[0].id)).status).toBe(200);

			expect(head.prompt).not.toBe(questions[0].prompt);
			expect((await currentQuestion(one, sam.cookie)).body).toEqual({
				question: studentView(questions[0]),
				phase: "open",
				answer: answer(questions[0], 2).answer,
				feedback: null,
			});
			const kim = await joined(session, "Kim");
			expect((await currentQuestion(two, kim.cookie)).body).toEqual({
				question: studentView(questions[0]),
				phase: "open",
				answer: null,
				feedback: null,
			});
			await answered(two, kim.cookie, questions[0], 2);
			const tallied = await results(one, ada, session.id, questions[0].id);
			expect(tallied.body.results).toMatchObject({ responseCount: 2, options: tally(questions[0], [0, 0, 2]) });
			expect((await versionsOf(questions[0].id)).map((version) => version.number)).toEqual([1]);
		});

		it("refuses with 409 'open in a session' an edit of the question on screen, answered or not, and changes nothing", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 1);
			const answeredBefore = await headRow(questions[0].id);

			const answeredEdit = await replaceQuestion(two, ada, questions[0].collectionId, questions[0].id, editBody(questions[0]));

			expectJsonError(answeredEdit, 409, QUESTION_OPEN_NO_EDIT);
			expect(await headRow(questions[0].id)).toEqual(answeredBefore);

			expect((await setCurrent(one, session.id, ada, questions[1].id)).status).toBe(200);
			const unansweredBefore = await headRow(questions[1].id);
			const unansweredEdit = await replaceQuestion(one, ada, questions[1].collectionId, questions[1].id, editBody(questions[1]));

			expectJsonError(unansweredEdit, 409, QUESTION_OPEN_NO_EDIT);
			expect(await headRow(questions[1].id)).toEqual(unansweredBefore);
			const read = await readQuestion(two, ada, questions[1].collectionId, questions[1].id);
			expect(questionResponseSchema.parse(read.body).question.inUse).toBe(true);
		});

		it("takes the edit of an answered question once it is closed, while its session is still live", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 0);
			expectJsonError(await replaceQuestion(one, ada, questions[0].collectionId, questions[0].id, editBody(questions[0])), 409, QUESTION_OPEN_NO_EDIT);

			expect((await setCurrent(two, session.id, ada, null)).status).toBe(200);
			const head = await edited(two, ada, questions[0]);

			expect(head).toMatchObject({ hasResponses: true, inUse: false, prompt: `${questions[0].prompt} (edited)` });
		});
	});

	describe("criterion 6: a question is not deleted while on screen", () => {
		it("refuses with 409 'open in a session' a delete of the answered question on screen, and neither hides nor removes it", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 0);
			const before = await everythingAbout(questions[0].id);

			const res = await deleteQuestion(two, ada, questions[0].collectionId, questions[0].id);

			expectJsonError(res, 409, QUESTION_OPEN_NO_DELETE);
			expect(await everythingAbout(questions[0].id)).toEqual(before);
			expect(before.head.deleted_at).toBeNull();
			expect((await listed(one, ada, questions[0].collectionId)).map((question) => question.id)).toEqual([questions[0].id]);
		});

		it("refuses with 409 'open in a session' a delete of the unanswered question on screen", async () => {
			const ada = await instructor("Ada");
			const { questions } = await started(ada);
			const before = await everythingAbout(questions[0].id);

			const res = await deleteQuestion(one, ada, questions[0].collectionId, questions[0].id);

			expectJsonError(res, 409, QUESTION_OPEN_NO_DELETE);
			expect(await everythingAbout(questions[0].id)).toEqual(before);
		});
	});

	describe("criterion 7: deleting a question a session has pinned hides it", () => {
		it("answers 204 for an answered question and keeps its row, versions, pins and answers, with deleted_at set", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 1);
			expect((await end(one, session.id, ada)).status).toBe(200);
			const before = await everythingAbout(questions[0].id);

			const res = await deleteQuestion(two, ada, questions[0].collectionId, questions[0].id);

			expect(res.status, res.text).toBe(204);
			const after = await everythingAbout(questions[0].id);
			expect(after.head, "the hidden question's row stays").toBeDefined();
			expect(after.head.deleted_at).not.toBeNull();
			expect({ prompt: after.head.prompt, content: after.head.content }).toEqual({ prompt: before.head.prompt, content: before.head.content });
			expect({ versions: after.versions, pins: after.pins, responses: after.responses }).toEqual({
				versions: before.versions,
				pins: before.pins,
				responses: before.responses,
			});
		});

		it("still reads the hidden question's results in the session that pinned it, unchanged", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			await answered(one, sam.cookie, questions[0], 1);
			await answered(two, kim.cookie, questions[0], 2);
			expect((await end(one, session.id, ada)).status).toBe(200);
			const before = await results(one, ada, session.id, questions[0].id);
			expect(before.status, before.text).toBe(200);

			await deleted(one, ada, questions[0]);
			const after = await results(two, ada, session.id, questions[0].id);

			expect(after.status, after.text).toBe(200);
			expect(after.body).toEqual(before.body);
			expect(after.body.results).toMatchObject({ questionId: questions[0].id, responseCount: 2, options: tally(questions[0], [0, 1, 1]) });
		});

		it("hides a question a session opened but nobody answered, rather than deleting it", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			expect((await setCurrent(one, session.id, ada, questions[1].id)).status).toBe(200);
			const before = await everythingAbout(questions[0].id);
			expect(before.pins).toHaveLength(1);
			expect(before.responses).toEqual([]);

			await deleted(two, ada, questions[0]);

			const after = await everythingAbout(questions[0].id);
			expect(after.head, "a pinned question is hidden, not deleted").toBeDefined();
			expect(after.head.deleted_at).not.toBeNull();
			expect({ versions: after.versions, pins: after.pins }).toEqual({ versions: before.versions, pins: before.pins });
			expect((await results(one, ada, session.id, questions[0].id)).status).toBe(200);
		});

		it("leaves the list, and answers 404 to GET, PUT and DELETE of the hidden question, the same as an unknown question", async () => {
			const ada = await instructor("Ada");
			const { session, questions, collection } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 0);
			expect((await end(one, session.id, ada)).status).toBe(200);
			await deleted(one, ada, questions[0]);
			const hiddenRow = await headRow(questions[0].id);
			const unknownId = randomUUID();

			expect((await listed(two, ada, collection.id)).map((question) => question.id)).toEqual([questions[1].id]);
			const reads = [await readQuestion(one, ada, collection.id, questions[0].id), await readQuestion(two, ada, collection.id, unknownId)];
			const edits = [
				await replaceQuestion(two, ada, collection.id, questions[0].id, editBody(questions[0])),
				await replaceQuestion(one, ada, collection.id, unknownId, editBody(questions[0])),
			];
			const deletes = [await deleteQuestion(one, ada, collection.id, questions[0].id), await deleteQuestion(two, ada, collection.id, unknownId)];

			for (const [hidden, unknown] of [reads, edits, deletes]) {
				expectJsonError(hidden, 404, QUESTION_NOT_FOUND);
				expect(snapshot(hidden)).toEqual(snapshot(unknown));
			}
			expect(await headRow(questions[0].id), "a refused edit or delete leaves the hidden row alone").toEqual(hiddenRow);
		});

		it("keeps the visible questions' positions contiguous, and gives the next new question the next one", async () => {
			const ada = await instructor("Ada");
			const { session, questions, collection } = await started(ada, [mcq("Q1"), mcq("Q2"), mcq("Q3")], { open: false });
			expect((await setCurrent(one, session.id, ada, questions[1].id)).status).toBe(200);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[1], 0);
			expect((await end(one, session.id, ada)).status).toBe(200);

			await deleted(two, ada, questions[1]);
			const afterHide = await listed(one, ada, collection.id);
			const added = await createQuestion(two.app, ada, collection.id, mcq("Q4"));
			const afterCreate = await listed(two, ada, collection.id);

			expect(afterHide.map((question) => [question.id, question.position])).toEqual([
				[questions[0].id, 0],
				[questions[2].id, 1],
			]);
			expect(added.position).toBe(2);
			expect(afterCreate.map((question) => [question.id, question.position])).toEqual([
				[questions[0].id, 0],
				[questions[2].id, 1],
				[added.id, 2],
			]);
		});

		it("reorders only the visible questions, and answers the 'questions have changed' 409 when the hidden id is sent", async () => {
			const ada = await instructor("Ada");
			const { session, questions, collection } = await started(ada, [mcq("Q1"), mcq("Q2"), mcq("Q3")]);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 0);
			expect((await end(one, session.id, ada)).status).toBe(200);
			await deleted(one, ada, questions[0]);
			const before = await listed(one, ada, collection.id);

			const withHidden = await reorder(two, ada, collection.id, [questions[2].id, questions[1].id, questions[0].id]);
			const hiddenOnly = await reorder(one, ada, collection.id, [questions[0].id]);

			expectJsonError(withHidden, 409, QUESTIONS_CHANGED);
			expectJsonError(hiddenOnly, 409, QUESTIONS_CHANGED);
			expect(await listed(two, ada, collection.id)).toEqual(before);

			const visibleOnly = await reorder(two, ada, collection.id, [questions[2].id, questions[1].id]);

			expect(visibleOnly.status, visibleOnly.text).toBe(200);
			expect(questionListResponseSchema.parse(visibleOnly.body).questions.map((question) => [question.id, question.position])).toEqual([
				[questions[2].id, 0],
				[questions[1].id, 1],
			]);
			expect((await headRow(questions[0].id)).deleted_at).not.toBeNull();
		});

		it("lets no session open the hidden question: 404 like an unknown question, with no new version or pin", async () => {
			const ada = await instructor("Ada");
			const { session, questions, collection } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 0);
			expect((await setCurrent(one, session.id, ada, questions[1].id)).status).toBe(200);
			await deleted(two, ada, questions[0]);
			const before = { versions: await versionsOf(questions[0].id), pins: await pinsOfQuestion(questions[0].id) };

			const reopen = await setCurrent(one, session.id, ada, questions[0].id);
			const unknownInLive = await setCurrent(two, session.id, ada, randomUUID());

			expectJsonError(reopen, 404, QUESTION_NOT_FOUND);
			expect(snapshot(reopen)).toEqual(snapshot(unknownInLive));
			const [liveSession] = await currentQuestionIdOf(session.id);
			expect(liveSession.current_question_id).toBe(questions[1].id);

			expect((await end(two, session.id, ada)).status).toBe(200);
			const next = await startSession(ada, collection.id);
			const firstOpen = await setCurrent(two, next.id, ada, questions[0].id);
			const unknownInNext = await setCurrent(one, next.id, ada, randomUUID());

			expectJsonError(firstOpen, 404, QUESTION_NOT_FOUND);
			expect(snapshot(firstOpen)).toEqual(snapshot(unknownInNext));
			expect({ versions: await versionsOf(questions[0].id), pins: await pinsOfQuestion(questions[0].id) }).toEqual(before);
			const [nextSession] = await currentQuestionIdOf(next.id);
			expect(nextSession.current_question_id).toBeNull();
		});

		it("refuses to start a session of a collection whose only question is hidden, as one with no questions", async () => {
			const ada = await instructor("Ada");
			const { session, questions, collection } = await started(ada);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 0);
			expect((await end(one, session.id, ada)).status).toBe(200);
			await deleted(one, ada, questions[0]);

			const res = await http(two).post(`/api/collections/${collection.id}/sessions`).set("Cookie", ada.cookie).send({});

			expectJsonError(res, 409, COLLECTION_HAS_NO_QUESTIONS);
		});

		it("answers one 204 and one 404 to two deletes of the same pinned question racing on both replicas", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 0);
			expect((await setCurrent(one, session.id, ada, questions[1].id)).status).toBe(200);

			const racing = await Promise.all([
				deleteQuestion(one, ada, questions[0].collectionId, questions[0].id),
				deleteQuestion(two, ada, questions[0].collectionId, questions[0].id),
			]);

			expect(racing.map((res) => res.status).sort()).toEqual([204, 404]);
			expectJsonError(racing.find((res) => res.status === 404) as Response, 404, QUESTION_NOT_FOUND);
			expect((await headRow(questions[0].id)).deleted_at).not.toBeNull();
			expect((await listed(two, ada, questions[0].collectionId)).map((question) => [question.id, question.position])).toEqual([
				[questions[1].id, 0],
			]);
		});

		it("still deletes a collection holding a hidden question, with everything under it", async () => {
			const ada = await instructor("Ada");
			const { session, questions, collection } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 0);
			expect((await end(one, session.id, ada)).status).toBe(200);
			await deleted(two, ada, questions[0]);

			const res = await http(one).delete(`/api/collections/${collection.id}`).set("Cookie", ada.cookie).send({});

			expect(res.status, res.text).toBe(204);
			expect(await everythingAbout(questions[0].id)).toEqual({ head: undefined, versions: [], pins: [], responses: [] });
			expect(await postgres.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, session.id))).toEqual([]);
		});
	});

	describe("criterion 7: a question no session has pinned is deleted outright", () => {
		it("removes the row and closes up the positions, even when a session of the collection has run", async () => {
			const ada = await instructor("Ada");
			const { session, questions, collection } = await started(ada, [mcq("Q1"), mcq("Q2"), mcq("Q3")]);
			expect((await end(one, session.id, ada)).status).toBe(200);

			await deleted(two, ada, questions[1]);

			expect(await everythingAbout(questions[1].id)).toEqual({ head: undefined, versions: [], pins: [], responses: [] });
			expect((await listed(one, ada, collection.id)).map((question) => [question.id, question.position])).toEqual([
				[questions[0].id, 0],
				[questions[2].id, 1],
			]);
		});
	});

	describe("GET /api/sessions/:sessionId/pins: what a reopen of each pinned question will show", () => {
		it("lists each pinned question once, saying whether it was edited since and answered in this session, and leaves out questions never opened", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2"), mcq("Q3")]);
			expect((await setCurrent(one, session.id, ada, questions[1].id)).status).toBe(200);
			const sam = await joined(session, "Sam");
			await answered(two, sam.cookie, questions[1], 0);

			const pins = await pinsOf(two, ada, session.id);

			expect(pins).toEqual(
				byQuestionId([
					{ questionId: questions[0].id, editedSincePinned: false, answeredInSession: false },
					{ questionId: questions[1].id, editedSincePinned: false, answeredInSession: true },
				]),
			);
		});

		it("says editedSincePinned once a pinned question is edited, answered or not", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2"), mcq("Q3")]);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 0);
			expect((await setCurrent(one, session.id, ada, questions[1].id)).status).toBe(200);
			expect((await setCurrent(one, session.id, ada, questions[2].id)).status).toBe(200);

			await edited(two, ada, questions[0]);
			await edited(two, ada, questions[1]);

			expect(await pinsOf(one, ada, session.id)).toEqual(
				byQuestionId([
					{ questionId: questions[0].id, editedSincePinned: true, answeredInSession: true },
					{ questionId: questions[1].id, editedSincePinned: true, answeredInSession: false },
					{ questionId: questions[2].id, editedSincePinned: false, answeredInSession: false },
				]),
			);
		});

		it("stops saying editedSincePinned once a reopen moves the pin to the edit, and keeps saying it when an answer holds the pin", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2"), mcq("Q3")]);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 0);
			expect((await setCurrent(one, session.id, ada, questions[1].id)).status).toBe(200);
			expect((await setCurrent(one, session.id, ada, questions[2].id)).status).toBe(200);
			await edited(two, ada, questions[0]);
			await edited(two, ada, questions[1]);

			expect((await setCurrent(one, session.id, ada, questions[0].id)).status).toBe(200);
			expect((await setCurrent(two, session.id, ada, questions[1].id)).status).toBe(200);

			expect(await pinsOf(two, ada, session.id)).toEqual(
				byQuestionId([
					{ questionId: questions[0].id, editedSincePinned: true, answeredInSession: true },
					{ questionId: questions[1].id, editedSincePinned: false, answeredInSession: false },
					{ questionId: questions[2].id, editedSincePinned: false, answeredInSession: false },
				]),
			);
		});

		it("reads an ended session's pins, so its page can say an edit shows from the next session", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 0);
			expect((await end(one, session.id, ada)).status).toBe(200);

			await edited(two, ada, questions[0]);

			expect(await pinsOf(one, ada, session.id)).toEqual([
				{ questionId: questions[0].id, editedSincePinned: true, answeredInSession: true },
			]);
		});

		it("counts only this session's answers in answeredInSession", async () => {
			const ada = await instructor("Ada");
			const { session: first, questions, collection } = await started(ada);
			const sam = await joined(first, "Sam");
			await answered(one, sam.cookie, questions[0], 0);
			expect((await end(one, first.id, ada)).status).toBe(200);
			const second = await startSession(ada, collection.id);
			expect((await setCurrent(two, second.id, ada, questions[0].id)).status).toBe(200);

			expect(await pinsOf(one, ada, second.id)).toEqual([
				{ questionId: questions[0].id, editedSincePinned: false, answeredInSession: false },
			]);
			expect(await pinsOf(two, ada, first.id)).toEqual([
				{ questionId: questions[0].id, editedSincePinned: false, answeredInSession: true },
			]);
		});

		it("leaves out a pinned question once it is hidden", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const sam = await joined(session, "Sam");
			await answered(one, sam.cookie, questions[0], 0);
			expect((await setCurrent(one, session.id, ada, questions[1].id)).status).toBe(200);
			expect((await setCurrent(one, session.id, ada, null)).status).toBe(200);

			await deleted(two, ada, questions[0]);

			expect(await pinsOf(one, ada, session.id)).toEqual([
				{ questionId: questions[1].id, editedSincePinned: false, answeredInSession: false },
			]);
		});

		it("answers { pins: [] } for a session that has opened nothing", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada, [mcq("Q1")], { open: false });

			expect(await pinsOf(two, ada, session.id)).toEqual([]);
		});

		it("answers 401 to a signed-out request", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);

			expectJsonError(await pinsRequest(one, undefined, session.id), 401);
		});
	});

	describe("criterion 8: another instructor cannot edit, delete or read the pins of instructor A's questions and sessions", () => {
		it("answers 404 when B edits A's answered question, the same as an unknown question, and A's question is unchanged", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const adas = await started(ada, [mcq("Ada's")], { title: "Ada's" });
			const bobs = await started(bob, [mcq("Bob's")], { open: false, title: "Bob's" });
			const sam = await joined(adas.session, "Sam");
			await answered(one, sam.cookie, adas.questions[0], 0);
			expect((await end(one, adas.session.id, ada)).status).toBe(200);
			const before = await everythingAbout(adas.questions[0].id);

			const inAdasCollection = await replaceQuestion(one, bob, adas.collection.id, adas.questions[0].id, editBody(adas.questions[0]));
			const inBobsCollection = await replaceQuestion(two, bob, bobs.collection.id, adas.questions[0].id, editBody(adas.questions[0]));
			const unknown = await replaceQuestion(one, bob, bobs.collection.id, randomUUID(), editBody(adas.questions[0]));

			expectJsonError(inAdasCollection, 404, QUESTION_NOT_FOUND);
			expect(snapshot(inAdasCollection)).toEqual(snapshot(unknown));
			expect(snapshot(inBobsCollection)).toEqual(snapshot(unknown));
			expect(await everythingAbout(adas.questions[0].id)).toEqual(before);
		});

		it("answers 404 when B deletes A's pinned question, the same as an unknown question, and it is neither hidden nor removed", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const adas = await started(ada, [mcq("Ada's"), mcq("Ada's second")], { title: "Ada's" });
			const bobs = await started(bob, [mcq("Bob's")], { open: false, title: "Bob's" });
			const sam = await joined(adas.session, "Sam");
			await answered(one, sam.cookie, adas.questions[0], 0);
			expect((await end(one, adas.session.id, ada)).status).toBe(200);
			const before = await everythingAbout(adas.questions[0].id);
			const unpinnedBefore = await everythingAbout(adas.questions[1].id);

			const pinned = await deleteQuestion(one, bob, adas.collection.id, adas.questions[0].id);
			const unpinned = await deleteQuestion(two, bob, adas.collection.id, adas.questions[1].id);
			const throughBobsCollection = await deleteQuestion(two, bob, bobs.collection.id, adas.questions[0].id);
			const unknown = await deleteQuestion(one, bob, bobs.collection.id, randomUUID());

			expectJsonError(pinned, 404, QUESTION_NOT_FOUND);
			for (const res of [pinned, unpinned, throughBobsCollection]) {
				expect(snapshot(res)).toEqual(snapshot(unknown));
			}
			expect(await everythingAbout(adas.questions[0].id)).toEqual(before);
			expect(await everythingAbout(adas.questions[1].id)).toEqual(unpinnedBefore);
			expect((await listed(two, ada, adas.collection.id)).map((question) => question.id)).toEqual(
				adas.questions.map((question) => question.id),
			);
		});

		it("answers 404 to B for A's hidden question, the same as an unknown one, and leaves it hidden", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const adas = await started(ada, [mcq("Ada's"), mcq("Ada's second")], { title: "Ada's" });
			const sam = await joined(adas.session, "Sam");
			await answered(one, sam.cookie, adas.questions[0], 0);
			expect((await end(one, adas.session.id, ada)).status).toBe(200);
			await deleted(one, ada, adas.questions[0]);
			const before = await everythingAbout(adas.questions[0].id);
			const unknownId = randomUUID();

			const reads = [await readQuestion(two, bob, adas.collection.id, adas.questions[0].id), await readQuestion(one, bob, adas.collection.id, unknownId)];
			const edits = [
				await replaceQuestion(one, bob, adas.collection.id, adas.questions[0].id, editBody(adas.questions[0])),
				await replaceQuestion(two, bob, adas.collection.id, unknownId, editBody(adas.questions[0])),
			];
			const deletes = [await deleteQuestion(two, bob, adas.collection.id, adas.questions[0].id), await deleteQuestion(one, bob, adas.collection.id, unknownId)];

			for (const [hidden, unknown] of [reads, edits, deletes]) {
				expectJsonError(hidden, 404, QUESTION_NOT_FOUND);
				expect(snapshot(hidden)).toEqual(snapshot(unknown));
			}
			expect(await everythingAbout(adas.questions[0].id)).toEqual(before);
		});

		it("answers 404 'Session not found' when B reads the pins of A's session, the same as an unknown or malformed session id", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { session, questions } = await started(ada);
			const pinsBefore = await pinsOfQuestion(questions[0].id);

			const theirs = await pinsRequest(two, bob, session.id);
			const unknown = await pinsRequest(one, bob, randomUUID());
			const malformed = await pinsRequest(two, bob, "not-a-uuid");

			expectJsonError(theirs, 404, SESSION_NOT_FOUND);
			expect(snapshot(theirs)).toEqual(snapshot(unknown));
			expect(snapshot(theirs)).toEqual(snapshot(malformed));
			expect(await pinsOfQuestion(questions[0].id)).toEqual(pinsBefore);
			expect(await pinsOf(two, ada, session.id)).toEqual([
				{ questionId: questions[0].id, editedSincePinned: false, answeredInSession: false },
			]);
		});
	});
});
