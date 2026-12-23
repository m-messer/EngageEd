import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { and, asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Response } from "supertest";
import type { Redis } from "ioredis";
import { collectionResponseSchema, errorResponseSchema, participantSessionResponseSchema, type QuestionEnvelope as Question, QUESTION_CLOSED, questionResponseSchema, sessionSchema, type Session } from "@engageed/shared";
import { type McqQuestion } from "@engageed/plugin-mcq";
import {
	type NewResponse,
	questions as questionsTable,
	questionVersions,
	responses,
	schema,
	sessionQuestions,
	sessions,
	touchUpdatedAt,
} from "@engageed/db";
import { driverError } from "../../../src/services/pg-errors";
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

// Acceptance tests for F10 "question versions", db-pinning slice (criteria
// 1-5 and 8), written from the acceptance criteria and ADR-010 before any
// implementation. Two API replicas share a throwaway Postgres database and
// Valkey, as two API containers would. The table and column names are
// ADR-010's: question_versions (question_id, collection_id, number, type,
// prompt, content, created_at), session_questions (session_id, question_id,
// question_version_id) and responses.question_version_id; the tests read
// those rows directly. Skipped when Postgres or Valkey does not answer,
// unless REQUIRE_TEST_SERVICES=1.
//
// In this slice a question with responses still cannot be edited through the
// API (409 until the api-authoring slice), and an open question never can.
// Where a test needs the head of an answered or open question to change, it
// updates the questions row itself, the way the authoring route will, and
// says so; everywhere else it edits through the API.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("question versions acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const BATCH_MS = 150;
/** How long a held transaction is left open while requests queue behind it. */
const HOLD_MS = 400;

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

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

describe.skipIf(!reachable)("question versions acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance-versions:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const sessionIds: string[] = [];
	/** Transactions a test holds open; rolled back after each test, so a failing one never blocks the next. */
	const heldClients: Client[] = [];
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
		const connection = createRequestRedisConnection(redisUrl, "acceptance-versions");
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
		redis = createRequestRedisConnection(redisUrl, "acceptance-versions-check");
		connections.push(redis);
		one = await replica();
		two = await replica();
	});

	afterEach(async () => {
		for (const client of heldClients.splice(0)) {
			await heldDb(client).execute(sql`rollback`).catch(() => undefined);
			await client.end().catch(() => undefined);
		}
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

	/** A Drizzle database on one held connection, so its statements run in that connection's transaction. */
	const heldDb = (client: Client) => drizzle(client, { schema });

	/** Every version of a question, oldest first. */
	const versionsOf = (questionId: string) =>
		postgres.db
			.select({
				id: questionVersions.id,
				question_id: questionVersions.questionId,
				collection_id: questionVersions.collectionId,
				number: questionVersions.number,
				type: questionVersions.type,
				prompt: questionVersions.prompt,
				content: questionVersions.content,
				created_at: questionVersions.createdAt,
			})
			.from(questionVersions)
			.where(eq(questionVersions.questionId, questionId))
			.orderBy(asc(questionVersions.number));

	/** The version a session pins for a question, with its number and text; undefined when it pins none. */
	const pinOf = async (sessionId: string, questionId: string) => {
		const rows = await postgres.db
			.select({
				question_version_id: sessionQuestions.questionVersionId,
				number: questionVersions.number,
				prompt: questionVersions.prompt,
				content: questionVersions.content,
			})
			.from(sessionQuestions)
			.innerJoin(questionVersions, eq(questionVersions.id, sessionQuestions.questionVersionId))
			.where(and(eq(sessionQuestions.sessionId, sessionId), eq(sessionQuestions.questionId, questionId)));
		expect(rows.length, "one pin per session and question").toBeLessThanOrEqual(1);
		return rows[0];
	};

	/** Every pin a session holds. */
	const pinsOf = (sessionId: string) =>
		postgres.db
			.select({ question_id: sessionQuestions.questionId, question_version_id: sessionQuestions.questionVersionId })
			.from(sessionQuestions)
			.where(eq(sessionQuestions.sessionId, sessionId))
			.orderBy(asc(sessionQuestions.questionId));

	/** Every stored response of a session with the version it answered. */
	const responsesOf = (sessionId: string) =>
		postgres.db
			.select({
				participant_id: responses.participantId,
				question_id: responses.questionId,
				question_version_id: responses.questionVersionId,
				answer: responses.answer,
			})
			.from(responses)
			.where(eq(responses.sessionId, sessionId))
			.orderBy(asc(responses.participantId));

	/** The question a session has open, as its row holds it. */
	const currentQuestionIdOf = (sessionId: string) =>
		postgres.db
			.select({ current_question_id: sessions.currentQuestionId })
			.from(sessions)
			.where(eq(sessions.id, sessionId));

	const setCurrent = (target: Replica, sessionId: string, who: SignedInInstructor, questionId: string | null) =>
		http(target).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });
	const end = (target: Replica, sessionId: string, who: SignedInInstructor) =>
		http(target).post(`/api/sessions/${sessionId}/end`).set("Cookie", who.cookie).send({});
	const currentQuestion = (target: Replica, cookie: string) =>
		http(target).get("/api/participants/me/question").set("Cookie", cookie);
	const respond = (target: Replica, cookie: string, body: unknown) =>
		http(target).put("/api/participants/me/response").set("Cookie", cookie).send(body as object);
	const results = (target: Replica, cookie: string, sessionId: string, questionId: string) =>
		http(target).get(`/api/sessions/${sessionId}/questions/${questionId}/results`).set("Cookie", cookie);

	const instructor = (name: string) => signIn(one.app, oidc, name);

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
		{ open = true, title = "Week 8" }: { open?: boolean; title?: string } = {},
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

	/**
	 * The edit both helpers below make to a three-option question: a new
	 * prompt, the second option's text changed, the third option removed and a
	 * new option added in its place.
	 */
	const EDITED_PROMPT_SUFFIX = " (edited)";

	/** Edits `question` through PUT, as the instructor would; it must have no responses and not be open. */
	async function editThroughApi(who: SignedInInstructor, question: McqQuestion): Promise<McqQuestion> {
		const [first, second] = question.content.options;
		const res = await http(one)
			.put(`/api/collections/${question.collectionId}/questions/${question.id}`)
			.set("Cookie", who.cookie)
			.send({
				type: "io.github.m-messer.engageed.mcq",
				prompt: `${question.prompt}${EDITED_PROMPT_SUFFIX}`,
				content: {
					allowMultiple: question.content.allowMultiple,
					options: [
						{ id: first.id, text: first.text, correct: first.correct },
						{ id: second.id, text: `${second.text}${EDITED_PROMPT_SUFFIX}`, correct: second.correct },
						{ text: "A new option", correct: false },
					],
				},
			});
		expect(res.status, res.text).toBe(200);
		return questionResponseSchema.parse(res.body).question as McqQuestion;
	}

	/**
	 * Makes the same edit by updating the questions row, moving updated_at as
	 * touchUpdatedAt does. Only for a question the API will not edit in this
	 * slice: one that is open, or one that has responses.
	 */
	async function editInDatabase(question: McqQuestion): Promise<McqQuestion> {
		const [first, second] = question.content.options;
		const content = {
			allowMultiple: question.content.allowMultiple,
			options: [first, { ...second, text: `${second.text}${EDITED_PROMPT_SUFFIX}` }, { id: randomUUID(), text: "A new option", correct: false }],
		};
		const prompt = `${question.prompt}${EDITED_PROMPT_SUFFIX}`;
		await postgres.db
			.update(questionsTable)
			.set({ prompt, content, updatedAt: touchUpdatedAt(questionsTable) })
			.where(eq(questionsTable.id, question.id));
		return { ...question, prompt, content };
	}

	/** A connection with a transaction begun, which afterEach rolls back if the test does not finish it. */
	async function heldTransaction() {
		const client = new Client({ connectionString: database.url });
		await client.connect();
		heldClients.push(client);
		// Left open across requests, so it cannot be a db.transaction callback.
		await heldDb(client).execute(sql`begin`);
		return client;
	}

	async function finishHeld(client: Client, how: "commit" | "rollback") {
		heldClients.splice(heldClients.indexOf(client), 1);
		await heldDb(client).execute(how === "commit" ? sql`commit` : sql`rollback`);
		await client.end();
	}

	/** A transaction left open holding the session row for update, as any change to the session does mid-flight. */
	async function lockingTransaction(sessionId: string) {
		const client = await heldTransaction();
		await heldDb(client).select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)).for("update");
		return { finish: (how: "commit" | "rollback") => finishHeld(client, how) };
	}

	/**
	 * An answer in flight, left open: it holds the session row FOR SHARE while
	 * the question is open, as ADR-009's write does, and has inserted its row
	 * on the version the session pins.
	 */
	async function answeringTransaction(
		session: Session,
		question: McqQuestion,
		participantId: string,
		questionVersionId: string,
		optionIndex: number,
	) {
		const client = await heldTransaction();
		const locked = await heldDb(client)
			.select({ id: sessions.id })
			.from(sessions)
			.where(and(eq(sessions.id, session.id), eq(sessions.status, "live"), eq(sessions.currentQuestionId, question.id)))
			.for("share");
		expect(locked.length, "the question is open while the answer is in flight").toBe(1);
		await heldDb(client)
			.insert(responses)
			.values({
				sessionId: session.id,
				collectionId: session.collectionId,
				participantId,
				questionId: question.id,
				questionVersionId,
				answer: answer(question, optionIndex).answer,
			});
		return { finish: (how: "commit" | "rollback") => finishHeld(client, how) };
	}

	/** Runs `statement` and returns the Postgres error code it fails with, or undefined if it succeeds. */
	async function failureCode(statement: () => PromiseLike<unknown>): Promise<string | undefined> {
		try {
			await statement();
			return undefined;
		} catch (error) {
			return (driverError(error) as { code?: string }).code;
		}
	}

	describe("schema", () => {
		it("adds questions.deleted_at, null for a question in its collection", async () => {
			const ada = await instructor("Ada");
			const { questions } = await started(ada, [mcq("Q1")], { open: false });

			const rows = await postgres.db
				.select({ deleted_at: questionsTable.deletedAt })
				.from(questionsTable)
				.where(eq(questionsTable.id, questions[0].id));

			expect(rows).toEqual([{ deleted_at: null }]);
		});

		it("numbers a question's versions uniquely, and requires every response to name its version", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const { participant } = await joined(session);
			const [version] = await versionsOf(questions[0].id);
			expect(version, "the open made version 1").toBeDefined();

			const duplicateNumber = await failureCode(() =>
				postgres.db.insert(questionVersions).values({
					questionId: questions[0].id,
					collectionId: questions[0].collectionId,
					number: 1,
					type: "io.github.m-messer.engageed.mcq",
					prompt: "Again",
					content: questions[0].content,
				}),
			);
			// Without question_version_id, which the types require, so the row is cast to reach the database's check.
			const withoutVersion = await failureCode(() =>
				postgres.db.insert(responses).values({
					sessionId: session.id,
					collectionId: session.collectionId,
					participantId: participant.id,
					questionId: questions[0].id,
					answer: answer(questions[0], 0).answer,
				} as NewResponse),
			);

			// unique_violation and not_null_violation.
			expect(duplicateNumber).toBe("23505");
			expect(withoutVersion).toBe("23502");
		});
	});

	describe("criterion 1: the first open of a question in a session pins a version", () => {
		it("makes version 1, a snapshot of the question, pins it to the session, and shows the student its text", async () => {
			const ada = await instructor("Ada");
			const { session, questions, collection } = await started(ada, [mcq("Which is a vector?"), mcq("Never opened")]);
			const { cookie } = await joined(session);

			const versions = await versionsOf(questions[0].id);

			expect(versions).toHaveLength(1);
			expect(versions[0]).toMatchObject({
				question_id: questions[0].id,
				collection_id: collection.id,
				number: 1,
				type: "io.github.m-messer.engageed.mcq",
				prompt: questions[0].prompt,
				content: questions[0].content,
			});
			expect((await pinOf(session.id, questions[0].id))?.question_version_id).toBe(versions[0].id);
			const shown = await currentQuestion(two, cookie);
			expect(shown.status, shown.text).toBe(200);
			expect(shown.body).toEqual({ question: studentView(questions[0]), phase: "open", answer: null, feedback: null });
			// Versions are made when a session first shows a question, not before.
			expect(await versionsOf(questions[1].id)).toEqual([]);
			expect(await pinsOf(session.id)).toEqual([{ question_id: questions[0].id, question_version_id: versions[0].id }]);
		});

		it("reuses the latest version in a later session when the question has not changed since", async () => {
			const ada = await instructor("Ada");
			const { session: first, questions, collection } = await started(ada);
			expect((await end(one, first.id, ada)).status).toBe(200);

			const second = await startSession(ada, collection.id);
			expect((await setCurrent(two, second.id, ada, questions[0].id)).status).toBe(200);

			const versions = await versionsOf(questions[0].id);
			expect(versions).toHaveLength(1);
			expect((await pinOf(first.id, questions[0].id))?.question_version_id).toBe(versions[0].id);
			expect((await pinOf(second.id, questions[0].id))?.question_version_id).toBe(versions[0].id);
		});

		it("makes version 2 for a later session when the question was edited since version 1, and the earlier session keeps version 1", async () => {
			const ada = await instructor("Ada");
			const { session: first, questions, collection } = await started(ada);
			expect((await end(one, first.id, ada)).status).toBe(200);
			const edited = await editThroughApi(ada, questions[0]);

			const second = await startSession(ada, collection.id);
			expect((await setCurrent(one, second.id, ada, questions[0].id)).status).toBe(200);
			const { cookie } = await joined(second, "Lee");

			const versions = await versionsOf(questions[0].id);
			expect(versions.map((version) => version.number)).toEqual([1, 2]);
			expect(versions[1]).toMatchObject({ prompt: edited.prompt, content: edited.content });
			expect(versions[0]).toMatchObject({ prompt: questions[0].prompt, content: questions[0].content });
			expect(await pinOf(first.id, questions[0].id)).toMatchObject({ question_version_id: versions[0].id, number: 1 });
			expect(await pinOf(second.id, questions[0].id)).toMatchObject({ question_version_id: versions[1].id, number: 2 });
			expect((await currentQuestion(two, cookie)).body).toEqual({ question: studentView(edited), phase: "open", answer: null, feedback: null });
		});

		it("makes exactly one version when several first opens of a question race across both replicas", async () => {
			// A collection has at most one session that has not ended, so racing
			// opens of one question can only come from one session (a double click,
			// two tabs): first with no version yet, then after an edit.
			const ada = await instructor("Ada");
			const { session: first, questions, collection } = await started(ada, [mcq("Q1"), mcq("Q2")], { open: false });

			const racing = async (sessionId: string) => {
				const opens = await Promise.all(
					Array.from({ length: 8 }, (_, index) => setCurrent(index % 2 === 0 ? one : two, sessionId, ada, questions[0].id)),
				);
				for (const res of opens) {
					expect(res.status, res.text).toBe(200);
				}
			};

			await racing(first.id);
			const afterFirst = await versionsOf(questions[0].id);
			expect(afterFirst.map((version) => version.number)).toEqual([1]);
			expect(await pinsOf(first.id)).toEqual([{ question_id: questions[0].id, question_version_id: afterFirst[0].id }]);

			expect((await end(one, first.id, ada)).status).toBe(200);
			await editThroughApi(ada, questions[0]);
			const second = await startSession(ada, collection.id);
			await racing(second.id);

			const afterEdit = await versionsOf(questions[0].id);
			expect(afterEdit.map((version) => version.number)).toEqual([1, 2]);
			expect(await pinsOf(second.id)).toEqual([{ question_id: questions[0].id, question_version_id: afterEdit[1].id }]);
		});
	});

	describe("criterion 2: students answer, and are tallied against, the pinned version", () => {
		it("stores the pinned version's id on every answer row, and keeps it when the answer is changed", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			const pinned = await pinOf(session.id, questions[0].id);
			expect(pinned).toBeDefined();

			expect((await respond(one, sam.cookie, answer(questions[0], 0))).status).toBe(200);
			expect((await respond(two, kim.cookie, answer(questions[0], 1))).status).toBe(200);
			expect((await respond(two, sam.cookie, answer(questions[0], 2))).status).toBe(200);

			const rows = await responsesOf(session.id);
			expect(rows).toHaveLength(2);
			for (const row of rows) {
				expect(row.question_version_id).toBe(pinned?.question_version_id);
			}
		});

		it("shows, checks and tallies against the pinned version when the question's row no longer matches it", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			expect((await respond(one, sam.cookie, answer(questions[0], 2))).status).toBe(200);
			// The question is open, so the API would refuse this edit: the row is
			// changed directly, standing in for a head that has moved on from the pin.
			const head = await editInDatabase(questions[0]);

			const shown = await currentQuestion(two, sam.cookie);
			const removedOption = await respond(one, kim.cookie, answer(questions[0], 2));
			const headOnlyOption = await respond(two, kim.cookie, answer(head, 2));
			const tallied = await results(one, ada.cookie, session.id, questions[0].id);

			expect(shown.body).toEqual({
				question: studentView(questions[0]),
				phase: "open",
				answer: answer(questions[0], 2).answer,
				feedback: null,
			});
			expect(removedOption.status, removedOption.text).toBe(200);
			expectJsonError(headOnlyOption, 400);
			expect(tallied.status, tallied.text).toBe(200);
			expect(tallied.body.results).toMatchObject({ responseCount: 2, options: tally(questions[0], [0, 0, 2]) });
		});
	});

	describe("criterion 3: an answer can only be stored for the version its session pins", () => {
		it("refuses, in the database, a response for a version of the question that another session pins", async () => {
			const ada = await instructor("Ada");
			const { session: first, questions, collection } = await started(ada);
			expect((await end(one, first.id, ada)).status).toBe(200);
			await editThroughApi(ada, questions[0]);
			const second = await startSession(ada, collection.id);
			expect((await setCurrent(one, second.id, ada, questions[0].id)).status).toBe(200);
			const { participant } = await joined(second);
			const firstPin = await pinOf(first.id, questions[0].id);
			const secondPin = await pinOf(second.id, questions[0].id);
			expect(firstPin?.question_version_id).toBeDefined();
			expect(secondPin?.question_version_id).not.toBe(firstPin?.question_version_id);
			const insert = (questionVersionId: string) => () =>
				postgres.db.insert(responses).values({
					sessionId: second.id,
					collectionId: collection.id,
					participantId: participant.id,
					questionId: questions[0].id,
					questionVersionId,
					answer: answer(questions[0], 0).answer,
				});

			// foreign_key_violation: session_questions has no (second, question, version 1).
			expect(await failureCode(insert(firstPin?.question_version_id))).toBe("23503");
			expect(await responsesOf(second.id)).toEqual([]);
			expect(await failureCode(insert(secondPin?.question_version_id))).toBeUndefined();
		});
	});

	describe("criterion 4: editing a question between sessions", () => {
		it("gives the next session the edited text while the earlier session's results still show the old options, the removed one included", async () => {
			const ada = await instructor("Ada");
			const { session: first, questions, collection } = await started(ada);
			const sam = await joined(first, "Sam");
			const kim = await joined(first, "Kim");
			expect((await respond(one, sam.cookie, answer(questions[0], 2))).status).toBe(200);
			expect((await respond(two, kim.cookie, answer(questions[0], 0))).status).toBe(200);
			expect((await end(one, first.id, ada)).status).toBe(200);
			// Answered, so the API refuses this edit until the api-authoring slice.
			const edited = await editInDatabase(questions[0]);

			const second = await startSession(ada, collection.id);
			expect((await setCurrent(two, second.id, ada, questions[0].id)).status).toBe(200);
			const lee = await joined(second, "Lee");
			const shown = await currentQuestion(one, lee.cookie);
			expect((await respond(one, lee.cookie, answer(edited, 2))).status).toBe(200);
			const firstResults = await results(two, ada.cookie, first.id, questions[0].id);
			const secondResults = await results(one, ada.cookie, second.id, questions[0].id);

			expect(shown.body).toEqual({ question: studentView(edited), phase: "open", answer: null, feedback: null });
			expect(firstResults.status, firstResults.text).toBe(200);
			expect(firstResults.body.results).toMatchObject({ responseCount: 2, options: tally(questions[0], [1, 0, 1]) });
			expect(secondResults.status, secondResults.text).toBe(200);
			expect(secondResults.body.results).toMatchObject({ responseCount: 1, options: tally(edited, [0, 0, 1]) });
			expect(await pinOf(first.id, questions[0].id)).toMatchObject({ number: 1, prompt: questions[0].prompt });
			expect(await pinOf(second.id, questions[0].id)).toMatchObject({ number: 2, prompt: edited.prompt });
		});
	});

	describe("criterion 5: reopening a question in the same session", () => {
		it("keeps version 1 on a reopen with no edit, and moves the pin to the edited version when nobody in the session has answered", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const { cookie } = await joined(session);
			expect((await setCurrent(one, session.id, ada, questions[1].id)).status).toBe(200);
			expect((await setCurrent(two, session.id, ada, questions[0].id)).status).toBe(200);
			expect((await versionsOf(questions[0].id)).map((version) => version.number)).toEqual([1]);
			expect((await setCurrent(one, session.id, ada, questions[1].id)).status).toBe(200);
			const edited = await editThroughApi(ada, questions[0]);

			expect((await setCurrent(two, session.id, ada, questions[0].id)).status).toBe(200);

			expect((await versionsOf(questions[0].id)).map((version) => version.number)).toEqual([1, 2]);
			expect(await pinOf(session.id, questions[0].id)).toMatchObject({ number: 2, prompt: edited.prompt });
			expect((await currentQuestion(one, cookie)).body).toEqual({ question: studentView(edited), phase: "open", answer: null, feedback: null });
			const accepted = await respond(two, cookie, answer(edited, 2));
			expect(accepted.status, accepted.text).toBe(200);
		});

		it("keeps the pinned version when someone in the session has answered, and makes no new version", async () => {
			const ada = await instructor("Ada");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const sam = await joined(session, "Sam");
			const kim = await joined(session, "Kim");
			expect((await respond(one, sam.cookie, answer(questions[0], 2))).status).toBe(200);
			const pinned = await pinOf(session.id, questions[0].id);
			expect((await setCurrent(one, session.id, ada, questions[1].id)).status).toBe(200);
			// Answered, so the API refuses this edit until the api-authoring slice.
			await editInDatabase(questions[0]);

			expect((await setCurrent(two, session.id, ada, questions[0].id)).status).toBe(200);

			expect(await pinOf(session.id, questions[0].id)).toEqual(pinned);
			expect((await versionsOf(questions[0].id)).map((version) => version.number)).toEqual([1]);
			expect((await currentQuestion(two, sam.cookie)).body).toEqual({
				question: studentView(questions[0]),
				phase: "open",
				answer: answer(questions[0], 2).answer,
				feedback: null,
			});
			const removedOption = await respond(one, kim.cookie, answer(questions[0], 2));
			expect(removedOption.status, removedOption.text).toBe(200);
			const tallied = await results(two, ada.cookie, session.id, questions[0].id);
			expect(tallied.body.results).toMatchObject({ responseCount: 2, options: tally(questions[0], [0, 0, 2]) });
		});

		it("moves the pin when only an earlier session has answered, since nobody in this session has", async () => {
			const ada = await instructor("Ada");
			const { session: first, questions, collection } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const sam = await joined(first, "Sam");
			expect((await respond(one, sam.cookie, answer(questions[0], 0))).status).toBe(200);
			expect((await end(one, first.id, ada)).status).toBe(200);
			const second = await startSession(ada, collection.id);
			expect((await setCurrent(one, second.id, ada, questions[0].id)).status).toBe(200);
			expect((await setCurrent(one, second.id, ada, questions[1].id)).status).toBe(200);
			// Answered in the first session, so the API refuses this edit until the api-authoring slice.
			const edited = await editInDatabase(questions[0]);

			expect((await setCurrent(two, second.id, ada, questions[0].id)).status).toBe(200);

			expect(await pinOf(second.id, questions[0].id)).toMatchObject({ number: 2, prompt: edited.prompt });
			expect(await pinOf(first.id, questions[0].id)).toMatchObject({ number: 1, prompt: questions[0].prompt });
			const kim = await joined(second, "Kim");
			expect((await currentQuestion(one, kim.cookie)).body).toEqual({
				question: studentView(edited),
				phase: "open",
				answer: null,
				feedback: null,
			});
		});

		describe("an answer racing the reopen", () => {
			/**
			 * Q1 open on version 1 with an answer in flight; the instructor then
			 * opens Q2, the head of Q1 changes and Q1 is reopened. The answer
			 * holds the session row, so the reopen waits for it.
			 */
			async function reopenBehindAnAnswer(how: "commit" | "rollback") {
				const ada = await instructor("Ada");
				const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
				const sam = await joined(session, "Sam");
				const pinned = await pinOf(session.id, questions[0].id);
				expect(pinned, "the open pinned a version").toBeDefined();
				const inFlight = await answeringTransaction(session, questions[0], sam.participant.id, pinned?.question_version_id, 2);
				let edited: McqQuestion | undefined;

				const reopening = (async () => {
					const closed = await setCurrent(one, session.id, ada, questions[1].id);
					expect(closed.status, closed.text).toBe(200);
					// Answered, or about to be, so the API would refuse this edit in this slice.
					edited = await editInDatabase(questions[0]);
					return setCurrent(two, session.id, ada, questions[0].id);
				})();
				await sleep(HOLD_MS);
				const [whileHeld] = await currentQuestionIdOf(session.id);
				expect(whileHeld.current_question_id, "nothing moved while the answer held the session").toBe(questions[0].id);
				await inFlight.finish(how);
				const reopened = await reopening;
				expect(reopened.status, reopened.text).toBe(200);
				return { session, questions, sam, pinned, edited: edited as McqQuestion };
			}

			it("keeps the pin, and the answer on it, when the answer commits first", async () => {
				const { session, questions, sam, pinned } = await reopenBehindAnAnswer("commit");

				expect(await pinOf(session.id, questions[0].id)).toEqual(pinned);
				expect((await versionsOf(questions[0].id)).map((version) => version.number)).toEqual([1]);
				const rows = await responsesOf(session.id);
				expect(rows.map((row) => row.question_version_id)).toEqual([pinned?.question_version_id]);
				expect((await currentQuestion(one, sam.cookie)).body).toEqual({
					question: studentView(questions[0]),
					phase: "open",
					answer: answer(questions[0], 2).answer,
					feedback: null,
				});
			});

			it("moves the pin to the edited version when that answer rolls back instead", async () => {
				const { session, questions, sam, edited } = await reopenBehindAnAnswer("rollback");

				expect(await pinOf(session.id, questions[0].id)).toMatchObject({ number: 2, prompt: edited.prompt });
				expect(await responsesOf(session.id)).toEqual([]);
				expect((await currentQuestion(one, sam.cookie)).body).toEqual({
					question: studentView(edited),
					phase: "open",
					answer: null,
					feedback: null,
				});
			});

			it("stores answers sent while the reopen waits on the session row only on the version the session ends up pinning", async () => {
				const ada = await instructor("Ada");
				const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
				const people = [];
				for (let index = 0; index < 8; index++) {
					people.push(await joined(session, `Student ${index}`));
				}
				expect((await setCurrent(one, session.id, ada, questions[1].id)).status).toBe(200);
				const edited = await editThroughApi(ada, questions[0]);
				const locker = await lockingTransaction(session.id);

				const reopen = setCurrent(one, session.id, ada, questions[0].id).then((res) => res);
				// Even-numbered students pick an option both versions have; the others
				// pick the one the edit removed, which only version 1 has.
				const sent = people.map((person, index) =>
					respond(index % 2 === 0 ? two : one, person.cookie, answer(questions[0], index % 2 === 0 ? 0 : 2)).then((res) => res),
				);
				await sleep(HOLD_MS);
				expect(await responsesOf(session.id)).toEqual([]);
				await locker.finish("commit");
				const reopened = await reopen;
				const outcomes = await Promise.all(sent);

				expect(reopened.status, reopened.text).toBe(200);
				const pinned = await pinOf(session.id, questions[0].id);
				expect(pinned).toMatchObject({ number: 2, prompt: edited.prompt });
				for (const [index, res] of outcomes.entries()) {
					if (res.status === 409) {
						expectJsonError(res, 409, QUESTION_CLOSED);
					} else if (index % 2 === 0) {
						expect(res.status, res.text).toBe(200);
					} else {
						// Accepted only by version 1, which the session no longer pins.
						expectJsonError(res, 400);
					}
				}
				const rows = await responsesOf(session.id);
				for (const row of rows) {
					expect(row.question_version_id).toBe(pinned?.question_version_id);
				}
				const late = await respond(two, people[0].cookie, answer(edited, 1));
				expect(late.status, late.text).toBe(200);
				for (const row of await responsesOf(session.id)) {
					expect(row.question_version_id).toBe(pinned?.question_version_id);
				}
			});
		});
	});

	describe("criterion 8: another instructor cannot open a question to mint a version", () => {
		it("answers 404 when B opens A's question in B's session, the same as an unknown question, and makes no version and no pin", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const adas = await started(ada, [mcq("Ada's")], { open: false, title: "Ada's" });
			const bobs = await started(bob, [mcq("Bob's")], { open: false, title: "Bob's" });

			const theirs = await setCurrent(one, bobs.session.id, bob, adas.questions[0].id);
			const unknown = await setCurrent(two, bobs.session.id, bob, randomUUID());

			expectJsonError(theirs, 404);
			expect(snapshot(theirs)).toEqual(snapshot(unknown));
			expect(await versionsOf(adas.questions[0].id)).toEqual([]);
			expect(await pinsOf(bobs.session.id)).toEqual([]);
			const [bobsSession] = await currentQuestionIdOf(bobs.session.id);
			expect(bobsSession.current_question_id).toBeNull();
			// Ada's own first open still makes her version 1.
			expect((await setCurrent(one, adas.session.id, ada, adas.questions[0].id)).status).toBe(200);
			expect((await versionsOf(adas.questions[0].id)).map((version) => version.number)).toEqual([1]);
		});

		it("answers 404 when B opens a question in A's session, the same as an unknown session, and leaves A's pins alone", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const { session, questions } = await started(ada, [mcq("Q1"), mcq("Q2")]);
			const pinsBefore = await pinsOf(session.id);
			expect(pinsBefore).toHaveLength(1);

			const theirs = await setCurrent(two, session.id, bob, questions[1].id);
			const unknown = await setCurrent(two, randomUUID(), bob, questions[1].id);

			expectJsonError(theirs, 404);
			expect(snapshot(theirs)).toEqual(snapshot(unknown));
			expect(await versionsOf(questions[1].id)).toEqual([]);
			expect(await pinsOf(session.id)).toEqual(pinsBefore);
			const [adasSession] = await currentQuestionIdOf(session.id);
			expect(adasSession.current_question_id).toBe(questions[0].id);
		});
	});
});
