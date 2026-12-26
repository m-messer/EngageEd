import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Response } from "supertest";
import type { Redis } from "ioredis";
import { z } from "zod";
import { asc, eq } from "drizzle-orm";
import { collectionResponseSchema, errorResponseSchema, type QuestionEnvelope as Question, QUESTION_EXPLANATION_MAX_LENGTH, questionListResponseSchema, questionResponseSchema, questionResultsResponseSchema, sessionPinSchema, type SessionPin, sessionSchema, type Session } from "@engageed/shared";
import { type McqQuestion } from "@engageed/plugin-mcq";
import { questions as questionsTable, questionVersions, sessionQuestions } from "@engageed/db";
import { COLLECTION_NOT_FOUND } from "../../../src/routes/collections";
import { QUESTION_NOT_FOUND, QUESTION_OPEN_NO_EDIT } from "../../../src/routes/questions";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createFakeOidc } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { http, loadLiveSessionSeams, type LiveSessionSeams, type Replica, startReplica } from "../../support/live-sessions";
import { loadParticipantSeams, type ParticipantSeams, TEST_PARTICIPANT_TOKEN } from "../../support/participants";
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

// Acceptance tests for F11 "answer feedback", api-authoring slice (criteria
// 1 and 2), written from the acceptance criteria, ADR-011, ADR-010 as amended
// and the shared contract before any implementation. A question's
// explanation and revealOnClose round-trip through the authoring routes; the
// explanation is versioned with the prompt and content and revealOnClose is
// not. What a session pinned is read through the results route, whose
// `question` is the version the session showed, and the number of versions
// and the pins are read with Drizzle from the columns that already exist.
// Skipped when Postgres or Valkey does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("answer feedback authoring acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const BATCH_MS = 150;

const EXPLANATION_TOO_LONG = `The explanation must be at most ${QUESTION_EXPLANATION_MAX_LENGTH} characters long.`;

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

/** Pins in question id order, so a comparison does not depend on the order the route lists them in. */
const byQuestionId = (pins: SessionPin[]) => [...pins].sort((left, right) => left.questionId.localeCompare(right.questionId));

/** An MCQ request body with three options, the first correct, and any extra fields. */
const mcq = (prompt: string, extra: { explanation?: unknown; revealOnClose?: unknown } = {}) => ({ ...mcqInput(prompt, 3), ...extra });

/**
 * The replace body that sends `question` back exactly as it is, option ids
 * included, with `extra` on top: only what `extra` names changes.
 */
const sameAs = (question: McqQuestion, extra: { explanation?: unknown; revealOnClose?: unknown } = {}) => ({
	type: "io.github.m-messer.engageed.mcq",
	prompt: question.prompt,
	content: {
		allowMultiple: question.content.allowMultiple,
		options: question.content.options.map(({ id, text, correct }) => ({ id, text, correct })),
	},
	...extra,
});

describe.skipIf(!reachable)("answer feedback authoring acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance-feedback-authoring:${randomBytes(4).toString("hex")}:`;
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
	let api: Replica;

	/** One API replica as src/index.ts builds it, answering and tallying. */
	const replica = async () => {
		const connection = createRequestRedisConnection(redisUrl, "acceptance-feedback-authoring");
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
		redis = createRequestRedisConnection(redisUrl, "acceptance-feedback-authoring-check");
		connections.push(redis);
		api = await replica();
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

	/** The stored head of a question as the columns that predate ADR-011 hold it. */
	const headRow = async (questionId: string) => {
		const rows = await postgres.db
			.select({
				prompt: questionsTable.prompt,
				content: questionsTable.content,
				updated_at: questionsTable.updatedAt,
				deleted_at: questionsTable.deletedAt,
			})
			.from(questionsTable)
			.where(eq(questionsTable.id, questionId));
		return rows[0];
	};

	/** Every version of a question, oldest first, by the columns that predate ADR-011. */
	const versionsOf = (questionId: string) =>
		postgres.db
			.select({ id: questionVersions.id, number: questionVersions.number })
			.from(questionVersions)
			.where(eq(questionVersions.questionId, questionId))
			.orderBy(asc(questionVersions.number));

	/** The version each session pins for a question. */
	const pinnedVersionOf = async (sessionId: string, questionId: string) => {
		const rows = await postgres.db
			.select({ session_id: sessionQuestions.sessionId, question_version_id: sessionQuestions.questionVersionId })
			.from(sessionQuestions)
			.where(eq(sessionQuestions.questionId, questionId));
		return rows.find((row) => row.session_id === sessionId)?.question_version_id;
	};

	const instructor = (name: string) => signIn(api.app, oidc, name);

	const createRequest = (who: SignedInInstructor, collectionId: string, body: object) =>
		http(api).post(`/api/collections/${collectionId}/questions`).set("Cookie", who.cookie).send(body);
	const readQuestion = (who: SignedInInstructor, collectionId: string, questionId: string) =>
		http(api).get(`/api/collections/${collectionId}/questions/${questionId}`).set("Cookie", who.cookie);
	const replaceQuestion = (who: SignedInInstructor, collectionId: string, questionId: string, body: object) =>
		http(api).put(`/api/collections/${collectionId}/questions/${questionId}`).set("Cookie", who.cookie).send(body);
	const setCurrent = (sessionId: string, who: SignedInInstructor, questionId: string | null) =>
		http(api).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });
	const end = (sessionId: string, who: SignedInInstructor) =>
		http(api).post(`/api/sessions/${sessionId}/end`).set("Cookie", who.cookie).send({});

	/** A new, empty collection of `who`'s. */
	async function newCollection(who: SignedInInstructor, title = "Week 10") {
		const res = await http(api).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201);
		return collectionResponseSchema.parse(res.body).collection;
	}

	/** The collection's visible questions as its owner lists them. */
	async function listed(who: SignedInInstructor, collectionId: string) {
		const res = await http(api).get(`/api/collections/${collectionId}/questions`).set("Cookie", who.cookie);
		expect(res.status, res.text).toBe(200);
		return questionListResponseSchema.parse(res.body).questions;
	}

	/** One question as its owner reads it. */
	async function read(who: SignedInInstructor, question: Pick<Question, "collectionId" | "id">) {
		const res = await readQuestion(who, question.collectionId, question.id);
		expect(res.status, res.text).toBe(200);
		return questionResponseSchema.parse(res.body).question;
	}

	/** Replaces `question` through PUT and expects the edit to be taken. */
	async function replaced(who: SignedInInstructor, question: Pick<Question, "collectionId" | "id">, body: object) {
		const res = await replaceQuestion(who, question.collectionId, question.id, body);
		expect(res.status, res.text).toBe(200);
		return questionResponseSchema.parse(res.body).question as McqQuestion;
	}

	/** A new session of `collectionId`, which must have none live. */
	async function startSession(who: SignedInInstructor, collectionId: string) {
		const res = await http(api).post(`/api/collections/${collectionId}/sessions`).set("Cookie", who.cookie).send({});
		expect(res.status, res.text).toBe(201);
		const session: Session = sessionSchema.parse(res.body.session);
		sessionIds.push(session.id);
		return session;
	}

	/** Opens `questionId` in the session and expects 200. */
	async function opened(who: SignedInInstructor, sessionId: string, questionId: string) {
		const res = await setCurrent(sessionId, who, questionId);
		expect(res.status, res.text).toBe(200);
	}

	/** Ends the session and expects 200. */
	async function ended(who: SignedInInstructor, sessionId: string) {
		const res = await end(sessionId, who);
		expect(res.status, res.text).toBe(200);
	}

	/** A new collection of `who`'s holding these questions, created through the API. */
	async function authored(who: SignedInInstructor, inputs: object[], title = "Week 10") {
		const collection = await newCollection(who, title);
		const questions: McqQuestion[] = [];
		for (const input of inputs) {
			questions.push((await createQuestion(api.app, who, collection.id, input)) as McqQuestion);
		}
		return { collection, questions };
	}

	/** The question as the session showed it, from the owner's results. */
	async function shownIn(who: SignedInInstructor, sessionId: string, questionId: string) {
		const res = await http(api).get(`/api/sessions/${sessionId}/questions/${questionId}/results`).set("Cookie", who.cookie);
		expect(res.status, res.text).toBe(200);
		return questionResultsResponseSchema.parse(res.body).question;
	}

	/** The session's pins as its owner reads them, checked against the strict contract. */
	async function pinsOf(who: SignedInInstructor, sessionId: string) {
		const res = await http(api).get(`/api/sessions/${sessionId}/pins`).set("Cookie", who.cookie);
		expect(res.status, res.text).toBe(200);
		return byQuestionId(strictPinsResponse.parse(res.body).pins);
	}

	describe("criterion 1: explanation and revealOnClose round-trip through create, replace and read", () => {
		it("creates a question with an explanation and revealOnClose, and reads and lists them back", async () => {
			const ada = await instructor("Ada");
			const collection = await newCollection(ada);
			const explanation = "Velocity has a **direction**, so it is a vector: $\\vec{v} = \\frac{d\\vec{x}}{dt}$.\n\n`speed` does not.";

			const res = await createRequest(ada, collection.id, mcq("Which is a vector?", { explanation, revealOnClose: true }));

			expect(res.status, res.text).toBe(201);
			const created = questionResponseSchema.parse(res.body).question;
			expect(created).toMatchObject({ explanation, revealOnClose: true });
			expect(await read(ada, created)).toEqual(created);
			expect(await listed(ada, collection.id)).toEqual([created]);
		});

		it("stores an empty explanation and revealOnClose false when the body leaves them out", async () => {
			const ada = await instructor("Ada");
			const collection = await newCollection(ada);

			const created = await createQuestion(api.app, ada, collection.id, mcq("Which?"));

			expect(created).toMatchObject({ explanation: "", revealOnClose: false });
			expect(await read(ada, created)).toMatchObject({ explanation: "", revealOnClose: false });
			expect((await listed(ada, collection.id))[0]).toMatchObject({ explanation: "", revealOnClose: false });
		});

		it("stores an explanation with nothing visible in it as \"\", and trims and normalises the line endings of one with text", async () => {
			const ada = await instructor("Ada");
			const collection = await newCollection(ada);

			const blank = await createQuestion(api.app, ada, collection.id, mcq("Blank", { explanation: "  \n\t \r\n " }));
			const padded = await createQuestion(
				api.app,
				ada,
				collection.id,
				mcq("Padded", { explanation: "  Because\r\nit has a direction.\r  " }),
			);

			expect(blank.explanation).toBe("");
			expect(padded.explanation).toBe("Because\nit has a direction.");
			expect((await read(ada, blank)).explanation).toBe("");
			expect((await read(ada, padded)).explanation).toBe("Because\nit has a direction.");
		});

		it(`takes an explanation of exactly ${QUESTION_EXPLANATION_MAX_LENGTH} characters and keeps every one`, async () => {
			const ada = await instructor("Ada");
			const collection = await newCollection(ada);
			const longest = "x".repeat(QUESTION_EXPLANATION_MAX_LENGTH);

			const created = await createQuestion(api.app, ada, collection.id, mcq("Longest", { explanation: longest }));

			expect(created.explanation).toBe(longest);
			expect((await read(ada, created)).explanation).toBe(longest);
		});

		it(`answers 400 to creating with an explanation of ${QUESTION_EXPLANATION_MAX_LENGTH + 1} characters, creating nothing`, async () => {
			const ada = await instructor("Ada");
			const collection = await newCollection(ada);

			const res = await createRequest(ada, collection.id, mcq("Too long", { explanation: "x".repeat(QUESTION_EXPLANATION_MAX_LENGTH + 1) }));

			expectJsonError(res, 400, EXPLANATION_TOO_LONG);
			expect(await listed(ada, collection.id)).toEqual([]);
		});

		it("answers 400 to creating with a revealOnClose that is not a boolean, or an explanation that is not text, creating nothing", async () => {
			const ada = await instructor("Ada");
			const collection = await newCollection(ada);

			const refused = [
				await createRequest(ada, collection.id, mcq("String", { revealOnClose: "true" })),
				await createRequest(ada, collection.id, mcq("Number", { revealOnClose: 1 })),
				await createRequest(ada, collection.id, mcq("Null", { revealOnClose: null })),
				await createRequest(ada, collection.id, mcq("Explanation number", { explanation: 42 })),
				await createRequest(ada, collection.id, mcq("Explanation null", { explanation: null })),
			];

			for (const res of refused) {
				expectJsonError(res, 400);
			}
			expect(await listed(ada, collection.id)).toEqual([]);
		});

		it("replaces the explanation and revealOnClose through PUT, and reads and lists the new ones", async () => {
			const ada = await instructor("Ada");
			const { collection, questions } = await authored(ada, [mcq("Which?")]);

			const head = await replaced(ada, questions[0], sameAs(questions[0], { explanation: "Now explained.", revealOnClose: true }));

			expect(head).toMatchObject({ explanation: "Now explained.", revealOnClose: true });
			expect(await read(ada, questions[0])).toEqual(head);
			expect(await listed(ada, collection.id)).toEqual([head]);
		});

		it("resets the explanation to \"\" and revealOnClose to false when a replace leaves them out, since PUT replaces the whole question", async () => {
			const ada = await instructor("Ada");
			const { collection, questions } = await authored(ada, [mcq("Which?", { explanation: "Set at first.", revealOnClose: true })]);
			expect(questions[0]).toMatchObject({ explanation: "Set at first.", revealOnClose: true });

			const head = await replaced(ada, questions[0], sameAs(questions[0]));

			expect(head).toMatchObject({ explanation: "", revealOnClose: false });
			expect(await read(ada, questions[0])).toMatchObject({ explanation: "", revealOnClose: false });
			expect((await listed(ada, collection.id))[0]).toMatchObject({ explanation: "", revealOnClose: false });
		});

		it("clears the explanation when a replace sends blank text", async () => {
			const ada = await instructor("Ada");
			const { questions } = await authored(ada, [mcq("Which?", { explanation: "Set at first." })]);
			expect(questions[0].explanation).toBe("Set at first.");

			const head = await replaced(ada, questions[0], sameAs(questions[0], { explanation: " \n " }));

			expect(head.explanation).toBe("");
			expect((await read(ada, questions[0])).explanation).toBe("");
		});

		it(`answers 400 to a replace with an explanation of ${QUESTION_EXPLANATION_MAX_LENGTH + 1} characters or a non-boolean revealOnClose, and the question is unchanged`, async () => {
			const ada = await instructor("Ada");
			const { questions } = await authored(ada, [mcq("Which?", { explanation: "Kept.", revealOnClose: true })]);
			const before = await read(ada, questions[0]);
			expect(before).toMatchObject({ explanation: "Kept.", revealOnClose: true });
			const rowBefore = await headRow(questions[0].id);

			const tooLong = await replaceQuestion(
				ada,
				questions[0].collectionId,
				questions[0].id,
				sameAs(questions[0], { explanation: "y".repeat(QUESTION_EXPLANATION_MAX_LENGTH + 1) }),
			);
			const notBoolean = await replaceQuestion(ada, questions[0].collectionId, questions[0].id, sameAs(questions[0], { revealOnClose: "yes" }));

			expectJsonError(tooLong, 400, EXPLANATION_TOO_LONG);
			expectJsonError(notBoolean, 400);
			expect(await read(ada, questions[0])).toEqual(before);
			expect(await headRow(questions[0].id)).toEqual(rowBefore);
		});

		it("answers 409 to changing the explanation or revealOnClose while the question is on screen in a live session, and the question is unchanged", async () => {
			const ada = await instructor("Ada");
			const { collection, questions } = await authored(ada, [mcq("Which?", { explanation: "Kept.", revealOnClose: false })]);
			const session = await startSession(ada, collection.id);
			await opened(ada, session.id, questions[0].id);
			const before = await read(ada, questions[0]);
			expect(before).toMatchObject({ explanation: "Kept.", revealOnClose: false, inUse: true });

			const explanationEdit = await replaceQuestion(ada, collection.id, questions[0].id, sameAs(questions[0], { explanation: "Changed." }));
			const revealToggle = await replaceQuestion(
				ada,
				collection.id,
				questions[0].id,
				sameAs(questions[0], { explanation: "Kept.", revealOnClose: true }),
			);

			expectJsonError(explanationEdit, 409, QUESTION_OPEN_NO_EDIT);
			expectJsonError(revealToggle, 409, QUESTION_OPEN_NO_EDIT);
			expect(await read(ada, questions[0])).toEqual(before);
		});

		it("reads a question stored before the columns had values as an empty explanation and revealOnClose false, and lets an edit set them", async () => {
			const ada = await instructor("Ada");
			const collection = await newCollection(ada);
			const content = {
				allowMultiple: false,
				options: [
					{ id: randomUUID(), text: "Velocity", correct: true },
					{ id: randomUUID(), text: "Speed", correct: false },
				],
			};
			const [inserted] = await postgres.db
				.insert(questionsTable)
				.values({ collectionId: collection.id, type: "io.github.m-messer.engageed.mcq", position: 0, prompt: "Stored before feedback", content })
				.returning({ id: questionsTable.id });
			const existing = { collectionId: collection.id, id: inserted.id };

			const readBack = (await read(ada, existing)) as McqQuestion;
			expect(readBack).toMatchObject({ prompt: "Stored before feedback", explanation: "", revealOnClose: false });
			expect((await listed(ada, collection.id))[0]).toMatchObject({ id: inserted.id, explanation: "", revealOnClose: false });

			const head = await replaced(ada, existing, sameAs(readBack, { explanation: "Added later.", revealOnClose: true }));
			expect(head).toMatchObject({ explanation: "Added later.", revealOnClose: true });
			expect(await read(ada, existing)).toMatchObject({ explanation: "Added later.", revealOnClose: true });
		});
	});

	describe("criterion 2: the explanation is versioned with the prompt and content; revealOnClose is not", () => {
		it("copies the explanation into the version a session pins, so the session shows it", async () => {
			const ada = await instructor("Ada");
			const { collection, questions } = await authored(ada, [mcq("Which?", { explanation: "The first explanation.", revealOnClose: true })]);
			const session = await startSession(ada, collection.id);

			await opened(ada, session.id, questions[0].id);

			expect((await shownIn(ada, session.id, questions[0].id)).explanation).toBe("The first explanation.");
			expect(await versionsOf(questions[0].id)).toHaveLength(1);
		});

		it("makes a new version for the next session after an edit of only the explanation, and the earlier session keeps the old one", async () => {
			const ada = await instructor("Ada");
			const { collection, questions } = await authored(ada, [mcq("Which?", { explanation: "The first explanation." })]);
			const first = await startSession(ada, collection.id);
			await opened(ada, first.id, questions[0].id);
			await ended(ada, first.id);
			const [firstVersion] = await versionsOf(questions[0].id);

			await replaced(ada, questions[0], sameAs(questions[0], { explanation: "The second explanation." }));
			const second = await startSession(ada, collection.id);
			await opened(ada, second.id, questions[0].id);

			const versions = await versionsOf(questions[0].id);
			expect(versions.map((version) => version.number)).toEqual([1, 2]);
			expect(await pinnedVersionOf(first.id, questions[0].id)).toBe(firstVersion.id);
			expect(await pinnedVersionOf(second.id, questions[0].id)).toBe(versions[1].id);
			expect((await shownIn(ada, second.id, questions[0].id)).explanation).toBe("The second explanation.");
			expect((await shownIn(ada, first.id, questions[0].id)).explanation).toBe("The first explanation.");
		});

		it("makes a new version when an explanation is added to a question pinned without one, or cleared from one pinned with one", async () => {
			const ada = await instructor("Ada");
			const { collection, questions } = await authored(ada, [mcq("Added"), mcq("Cleared", { explanation: "Will be cleared." })]);
			const first = await startSession(ada, collection.id);
			await opened(ada, first.id, questions[0].id);
			await opened(ada, first.id, questions[1].id);
			await ended(ada, first.id);

			await replaced(ada, questions[0], sameAs(questions[0], { explanation: "Added later." }));
			await replaced(ada, questions[1], sameAs(questions[1]));
			const second = await startSession(ada, collection.id);
			await opened(ada, second.id, questions[0].id);
			await opened(ada, second.id, questions[1].id);

			expect(await versionsOf(questions[0].id)).toHaveLength(2);
			expect(await versionsOf(questions[1].id)).toHaveLength(2);
			expect((await shownIn(ada, second.id, questions[0].id)).explanation).toBe("Added later.");
			expect((await shownIn(ada, second.id, questions[1].id)).explanation).toBe("");
			expect((await shownIn(ada, first.id, questions[1].id)).explanation).toBe("Will be cleared.");
		});

		it("reuses the pinned version for the next session after toggling only revealOnClose", async () => {
			const ada = await instructor("Ada");
			const { collection, questions } = await authored(ada, [mcq("Which?", { explanation: "Unchanged.", revealOnClose: false })]);
			const first = await startSession(ada, collection.id);
			await opened(ada, first.id, questions[0].id);
			await ended(ada, first.id);
			const versionsBefore = await versionsOf(questions[0].id);
			expect(versionsBefore).toHaveLength(1);

			const head = await replaced(ada, questions[0], sameAs(questions[0], { explanation: "Unchanged.", revealOnClose: true }));
			expect(head.revealOnClose).toBe(true);
			const second = await startSession(ada, collection.id);
			await opened(ada, second.id, questions[0].id);

			expect(await versionsOf(questions[0].id)).toEqual(versionsBefore);
			expect(await pinnedVersionOf(second.id, questions[0].id)).toBe(versionsBefore[0].id);
			expect((await shownIn(ada, second.id, questions[0].id)).explanation).toBe("Unchanged.");
		});

		it("makes no version when a replace sends blank text for an explanation that was already empty", async () => {
			const ada = await instructor("Ada");
			const { collection, questions } = await authored(ada, [mcq("Which?")]);
			const first = await startSession(ada, collection.id);
			await opened(ada, first.id, questions[0].id);
			await ended(ada, first.id);

			await replaced(ada, questions[0], sameAs(questions[0], { explanation: "  \n  " }));
			const second = await startSession(ada, collection.id);
			await opened(ada, second.id, questions[0].id);

			expect(await versionsOf(questions[0].id)).toHaveLength(1);
		});

		it("moves the pin to a new version when a question nobody answered is reopened in the same session after an explanation edit, and not after a revealOnClose toggle", async () => {
			const ada = await instructor("Ada");
			const { collection, questions } = await authored(ada, [
				mcq("Explained", { explanation: "Before the fix." }),
				mcq("Toggled", { explanation: "Stays." }),
				mcq("Elsewhere"),
			]);
			const session = await startSession(ada, collection.id);
			await opened(ada, session.id, questions[0].id);
			await opened(ada, session.id, questions[1].id);
			await opened(ada, session.id, questions[2].id);
			const toggledVersion = await pinnedVersionOf(session.id, questions[1].id);

			await replaced(ada, questions[0], sameAs(questions[0], { explanation: "After the fix." }));
			await replaced(ada, questions[1], sameAs(questions[1], { explanation: "Stays.", revealOnClose: true }));
			await opened(ada, session.id, questions[0].id);
			await opened(ada, session.id, questions[1].id);

			expect(await versionsOf(questions[0].id)).toHaveLength(2);
			expect((await shownIn(ada, session.id, questions[0].id)).explanation).toBe("After the fix.");
			expect(await versionsOf(questions[1].id)).toHaveLength(1);
			expect(await pinnedVersionOf(session.id, questions[1].id)).toBe(toggledVersion);
		});

		it("pins a version with an empty explanation for a question stored before the columns had values", async () => {
			const ada = await instructor("Ada");
			const collection = await newCollection(ada);
			const content = {
				allowMultiple: false,
				options: [
					{ id: randomUUID(), text: "Velocity", correct: true },
					{ id: randomUUID(), text: "Speed", correct: false },
				],
			};
			const [inserted] = await postgres.db
				.insert(questionsTable)
				.values({ collectionId: collection.id, type: "io.github.m-messer.engageed.mcq", position: 0, prompt: "Stored before feedback", content })
				.returning({ id: questionsTable.id });
			const session = await startSession(ada, collection.id);

			await opened(ada, session.id, inserted.id);

			expect((await shownIn(ada, session.id, inserted.id)).explanation).toBe("");
			expect(await versionsOf(inserted.id)).toHaveLength(1);
		});
	});

	describe("GET /api/sessions/:sessionId/pins after an explanation edit or a revealOnClose toggle", () => {
		it("says editedSincePinned after an explanation edit, and not after a revealOnClose toggle", async () => {
			const ada = await instructor("Ada");
			const { collection, questions } = await authored(ada, [
				mcq("Explained", { explanation: "Before." }),
				mcq("Toggled", { explanation: "Same.", revealOnClose: false }),
				mcq("Elsewhere"),
			]);
			const session = await startSession(ada, collection.id);
			await opened(ada, session.id, questions[0].id);
			await opened(ada, session.id, questions[1].id);
			await opened(ada, session.id, questions[2].id);

			await replaced(ada, questions[0], sameAs(questions[0], { explanation: "After." }));
			await replaced(ada, questions[1], sameAs(questions[1], { explanation: "Same.", revealOnClose: true }));

			expect(await pinsOf(ada, session.id)).toEqual(
				byQuestionId([
					{ questionId: questions[0].id, editedSincePinned: true, answeredInSession: false },
					{ questionId: questions[1].id, editedSincePinned: false, answeredInSession: false },
					{ questionId: questions[2].id, editedSincePinned: false, answeredInSession: false },
				]),
			);
		});
	});

	describe("another instructor cannot read or set instructor A's explanation and revealOnClose", () => {
		it("answers 404 when B replaces A's question with a new explanation and revealOnClose, the same as an unknown question, and A's question is unchanged", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const adas = await authored(ada, [mcq("Ada's", { explanation: "Ada's explanation.", revealOnClose: false })], "Ada's");
			const bobs = await authored(bob, [mcq("Bob's")], "Bob's");
			const session = await startSession(ada, adas.collection.id);
			await opened(ada, session.id, adas.questions[0].id);
			await ended(ada, session.id);
			const before = await read(ada, adas.questions[0]);
			expect(before).toMatchObject({ explanation: "Ada's explanation.", revealOnClose: false });
			const rowBefore = await headRow(adas.questions[0].id);
			const versionsBefore = await versionsOf(adas.questions[0].id);
			const body = sameAs(adas.questions[0], { explanation: "Bob's explanation.", revealOnClose: true });

			const inAdasCollection = await replaceQuestion(bob, adas.collection.id, adas.questions[0].id, body);
			const inBobsCollection = await replaceQuestion(bob, bobs.collection.id, adas.questions[0].id, body);
			const unknown = await replaceQuestion(bob, bobs.collection.id, randomUUID(), body);

			expectJsonError(inAdasCollection, 404, QUESTION_NOT_FOUND);
			expect(snapshot(inAdasCollection)).toEqual(snapshot(unknown));
			expect(snapshot(inBobsCollection)).toEqual(snapshot(unknown));
			expect(await read(ada, adas.questions[0])).toEqual(before);
			expect(await headRow(adas.questions[0].id)).toEqual(rowBefore);
			expect(await versionsOf(adas.questions[0].id)).toEqual(versionsBefore);
			expect((await shownIn(ada, session.id, adas.questions[0].id)).explanation).toBe("Ada's explanation.");
		});

		it("answers 404 when B reads A's explained question, the same as an unknown question, without its explanation", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const adas = await authored(ada, [mcq("Ada's", { explanation: "Only for Ada.", revealOnClose: true })], "Ada's");
			expect(adas.questions[0].explanation).toBe("Only for Ada.");

			const theirs = await readQuestion(bob, adas.collection.id, adas.questions[0].id);
			const unknown = await readQuestion(bob, adas.collection.id, randomUUID());

			expectJsonError(theirs, 404, QUESTION_NOT_FOUND);
			expect(snapshot(theirs)).toEqual(snapshot(unknown));
			expect(theirs.text).not.toContain("Only for Ada.");
		});

		it("answers 404 when B creates an explained question in A's collection, the same as an unknown collection, and creates nothing", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const adas = await authored(ada, [mcq("Ada's", { explanation: "Ada's." })], "Ada's");
			const listBefore = await listed(ada, adas.collection.id);
			expect(listBefore[0].explanation).toBe("Ada's.");
			const body = mcq("Bob's", { explanation: "Bob's explanation.", revealOnClose: true });

			const theirs = await createRequest(bob, adas.collection.id, body);
			const unknown = await createRequest(bob, randomUUID(), body);

			expectJsonError(theirs, 404, COLLECTION_NOT_FOUND);
			expect(snapshot(theirs)).toEqual(snapshot(unknown));
			expect(await listed(ada, adas.collection.id)).toEqual(listBefore);
		});
	});
});
