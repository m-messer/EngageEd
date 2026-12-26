import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Response } from "supertest";
import type { Redis } from "ioredis";
import { asc, eq } from "drizzle-orm";
import {
	collectionResponseSchema,
	errorResponseSchema,
	type EvaluateJob,
	participantSessionResponseSchema,
	previewAnswerResponseSchema,
	QUESTION_CLOSED,
	type Session,
	sessionResponseSchema,
	TOO_MANY_PREVIEWS,
	UNREADABLE_ANSWER,
} from "@engageed/shared";
import { participants as participantsTable, questions as questionsTable, responses as responsesTable } from "@engageed/db";
import { createParticipantsRouter, NOT_JOINED } from "../../../src/routes/participants";
import { DependencyUnavailableError } from "../../../src/services/errors";
import type { EvaluateQueue } from "../../../src/services/evaluate-queue";
import { createParticipantStore } from "../../../src/services/participants";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createResponseStore } from "../../../src/services/responses";
import { createResultsQueue } from "../../../src/services/results-queue";
import { createFakeOidc } from "../../support/auth";
import { recordedFacade } from "../../support/checkers";
import { signIn, type SignedInInstructor } from "../../support/collections";
import {
	http,
	loadLiveSessionSeams,
	type LiveSessionSeams,
	type Replica,
	startReplica,
} from "../../support/live-sessions";
import {
	clearedCookie,
	mintToken,
	PARTICIPANT_COOKIE_NAME,
	participantToken,
	TEST_PARTICIPANT_TOKEN,
} from "../../support/participants";
import { countingPreviews, createPreviewFacade, brokenRedis, loadPreviewSeams, type PreviewSeams } from "../../support/previews";
import { mathsExpressionInput, mcqInput, stackInput } from "../../support/questions";
import { createRecordingJobQueue, TEST_RESPONSE_LIMITS } from "../../support/responses";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F13 "parse preview", API slice, against live Postgres
// and Valkey: criteria A1 to A9, from ADR-014 and the shared contract.
//
// Replicas as src/index.ts builds them: `api` has the questions router with
// an authoring facade (the real facade over recording fakes with no preview)
// and the participants router with the preview service, over a preview
// facade of its own (the real facade over recording fakes that read back from
// a table), and a recording evaluate queue and results queue. `limited` has
// the same with a small per-participant preview limit, and `uncached` a
// Valkey cache that fails every command. They share Postgres and Valkey, so
// a participant's cookie works on each. Skipped when Postgres or Valkey does
// not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable =
	resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("parse preview API acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

// F14 (ADR-015, criterion A6): the 400 of previewing a type with no checker
// says only that the answer can't be previewed, replacing PREVIEW_NOT_MATHS.
// The sentence is written out, as @engageed/shared exports it as
// PREVIEW_NOT_SUPPORTED.
const PREVIEW_NOT_SUPPORTED = "Answers to this question can't be previewed.";
const BATCH_MS = 150;
const LIMIT = 3;
const CACHE_TTL_SECONDS = 600;
const CACHE_KEY = /^engageed:preview:[0-9a-f]{64}$/;
const PROMPT = "Simplify $2\\left(x+1\\right)$.";

function expectJsonError(res: Response, status: number, message?: string) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
	if (message !== undefined) {
		expect(res.body.error).toBe(message);
	}
}

/** LaTeX no earlier test has previewed, so a cached outcome of one test never answers another. */
const fresh = (prefix = "x+") => `${prefix}${randomBytes(6).toString("hex")}`;

describe.skipIf(!reachable)("parse preview API acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance-parse-preview:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const sessionIds: string[] = [];
	const oidc = createFakeOidc();
	const jobs = createRecordingJobQueue();
	const enqueued: EvaluateJob[] = [];
	const evaluateQueue: EvaluateQueue = {
		async enqueue(job) {
			if (job.revision < 0) {
				throw new DependencyUnavailableError("valkey");
			}
			enqueued.push(job);
		},
	};
	// The authoring facade has no preview of its own; the preview facade is the route's.
	const authoring = recordedFacade();
	const authoringPreviews = countingPreviews(authoring.facade);
	const previewer = createPreviewFacade();
	const previewKeysBefore = new Set<string>();
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let liveSeams: LiveSessionSeams;
	let previewSeams: PreviewSeams;
	let redis: Redis;
	let api: Replica;
	let limited: Replica;
	/** A second replica with the same limit, sharing Valkey with `limited`. */
	let limitedTwin: Replica;
	let uncached: Replica;

	/** A replica whose participants router previews through `previewer`, caching in `cache`. */
	async function startPreviewReplica({ previewMaxPerParticipant, cache }: { previewMaxPerParticipant: number; cache?: Redis }) {
		const connection = createRequestRedisConnection(redisUrl, "acceptance-parse-preview");
		connections.push(connection);
		const responses = createResponseStore(postgres.db);
		const resultsQueue = createResultsQueue(connection, jobs, { batchMs: BATCH_MS });
		const router = createParticipantsRouter({
			participants: createParticipantStore(postgres.db),
			limiter: createRedisRateLimiter(connection),
			limits: {
				joinMaxPerIp: 1000,
				joinWindowSeconds: 300,
				...TEST_RESPONSE_LIMITS,
				previewMaxPerParticipant,
				previewWindowSeconds: 60,
			},
			participantToken: TEST_PARTICIPANT_TOKEN,
			cookie: { secure: false },
			keyPrefix,
			responses,
			resultsQueue,
			evaluateQueue,
			answerPreviews: previewSeams.createAnswerPreviewService({
				db: postgres.db,
				checkers: previewer.facade,
				redis: cache ?? connection,
				log: () => undefined,
			}),
		} as Parameters<typeof createParticipantsRouter>[0]);
		const replica = await startReplica({
			postgres,
			redisUrl,
			keyPrefix,
			oidc,
			seams: liveSeams,
			connections,
			routers: [{ path: "/api/participants", router }],
			results: { responses, resultsQueue },
			checkers: authoringPreviews.facade,
		});
		replicas.push(replica);
		return replica;
	}

	beforeAll(async () => {
		liveSeams = await loadLiveSessionSeams();
		previewSeams = await loadPreviewSeams();
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = createRequestRedisConnection(redisUrl, "acceptance-parse-preview-check");
		connections.push(redis);
		for (const key of await redis.keys("engageed:preview:*")) {
			previewKeysBefore.add(key);
		}
		api = await startPreviewReplica({ previewMaxPerParticipant: 1000 });
		limited = await startPreviewReplica({ previewMaxPerParticipant: LIMIT });
		limitedTwin = await startPreviewReplica({ previewMaxPerParticipant: LIMIT });
		uncached = await startPreviewReplica({ previewMaxPerParticipant: 1000, cache: brokenRedis() });
	});

	beforeEach(() => {
		enqueued.length = 0;
		jobs.jobs.length = 0;
		previewer.use();
	});

	afterAll(async () => {
		await Promise.all(replicas.map((running) => running.close()));
		const added = (await redis.keys("engageed:preview:*")).filter((key) => !previewKeysBefore.has(key));
		const keys = [
			...added,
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

	const instructor = (name: string) => signIn(api.app, oidc, name);

	const parsedSession = (res: Response, status = 200): Session => {
		expect(res.status, res.text).toBe(status);
		return sessionResponseSchema.parse(res.body).session;
	};

	const createCollection = async (who: SignedInInstructor, title = "Calculus") => {
		const res = await http(api).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201);
		return collectionResponseSchema.parse(res.body).collection;
	};
	const createQuestion = async (who: SignedInInstructor, collectionId: string, body: object) => {
		const res = await http(api).post(`/api/collections/${collectionId}/questions`).set("Cookie", who.cookie).send(body);
		expect(res.status, res.text).toBe(201);
		return res.body.question as { id: string };
	};
	const setCurrent = (who: SignedInInstructor, sessionId: string, questionId: string | null) =>
		http(api).put(`/api/sessions/${sessionId}/current-question`).set("Cookie", who.cookie).send({ questionId });
	const closeQuestion = (who: SignedInInstructor, sessionId: string, questionId: string) =>
		http(api).post(`/api/sessions/${sessionId}/close-question`).set("Cookie", who.cookie).send({ questionId });
	const endSession = (who: SignedInInstructor, sessionId: string) =>
		http(api).post(`/api/sessions/${sessionId}/end`).set("Cookie", who.cookie).send({});
	const startSession = async (who: SignedInInstructor, collectionId: string) => {
		const res = await http(api).post(`/api/collections/${collectionId}/sessions`).set("Cookie", who.cookie).send({});
		const session = parsedSession(res, 201);
		sessionIds.push(session.id);
		return session;
	};

	/** Posts a preview on `replica`; the body defaults to the contract's. */
	const preview = (cookie: string, questionId: string, latex: string, replica: Replica = api) =>
		http(replica).post("/api/participants/me/preview").set("Cookie", cookie).send({ questionId, latex });

	/** Previews and expects a 200 with a body the contract parses. */
	async function previewed(cookie: string, questionId: string, latex: string, replica: Replica = api) {
		const res = await preview(cookie, questionId, latex, replica);
		expect(res.status, res.text).toBe(200);
		return previewAnswerResponseSchema.parse(res.body);
	}

	/** Joins `session` as `name`; the participant's id and the cookie to send. */
	async function joined(session: Pick<Session, "joinCode">, name = "Sam") {
		const res = await http(api).post("/api/participants").send({ joinCode: session.joinCode, displayName: name });
		expect(res.status, res.text).toBe(201);
		const token = participantToken(res);
		expect(token).toBeDefined();
		const body = participantSessionResponseSchema.parse(res.body);
		return { participantId: body.participant.id, cookie: `${PARTICIPANT_COOKIE_NAME}=${token}` };
	}

	/**
	 * A live session of a new collection of `who`'s with a maths expression
	 * question, a STACK question (AlgEquiv) and an MCQ, the maths question on
	 * screen and open.
	 */
	async function started(who: SignedInInstructor) {
		const collection = await createCollection(who);
		const maths = await createQuestion(who, collection.id, mathsExpressionInput(PROMPT, ["2x+2"]));
		const stack = await createQuestion(who, collection.id, stackInput("Factorise $x^2-1$.", "(x-1)(x+1)", "AlgEquiv"));
		const mcq = await createQuestion(who, collection.id, mcqInput("Which is a vector?", 2));
		const session = await startSession(who, collection.id);
		parsedSession(await setCurrent(who, session.id, maths.id));
		return { collection, maths, stack, mcq, session };
	}

	/** Valkey keys of previews added since the run began. */
	async function previewKeys() {
		return (await redis.keys("engageed:preview:*")).filter((key) => !previewKeysBefore.has(key));
	}

	const storedResponses = (questionId: string) =>
		postgres.db
			.select({
				id: responsesTable.id,
				participantId: responsesTable.participantId,
				answer: responsesTable.answer,
				evaluation: responsesTable.evaluation,
				revision: responsesTable.answerRevision,
				updatedAt: responsesTable.updatedAt,
			})
			.from(responsesTable)
			.where(eq(responsesTable.questionId, questionId))
			.orderBy(asc(responsesTable.createdAt));

	describe("A1: only a participant of a session may preview", () => {
		it("answers 401 to a request with no participant token, calling no checker", async () => {
			const ada = await instructor("Ada");
			const { maths } = await started(ada);

			const res = await http(api).post("/api/participants/me/preview").send({ questionId: maths.id, latex: fresh() });

			expectJsonError(res, 401, NOT_JOINED);
			expect(previewer.previewCount()).toBe(0);
		});

		it("answers 401 to an instructor's sign-in alone: it is not a participant token", async () => {
			const ada = await instructor("Ada");
			const { maths } = await started(ada);

			const res = await preview(ada.cookie, maths.id, fresh());

			expectJsonError(res, 401);
			expect(res.body.error).toBe(NOT_JOINED);
			expect(previewer.previewCount()).toBe(0);
		});

		it("answers 401 and clears the cookie for a token signed with another secret, or by no one", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			const forged = mintToken({ p: sam.participantId, s: session.id, e: Math.floor(Date.now() / 1000) + 600 }, "some-other-secret-0123456789abcdef-xyz");

			for (const token of [forged, "garbage"]) {
				const res = await preview(`${PARTICIPANT_COOKIE_NAME}=${token}`, maths.id, fresh());

				expectJsonError(res, 401, NOT_JOINED);
				expect(clearedCookie(res, PARTICIPANT_COOKIE_NAME)).toBe(true);
			}
			expect(previewer.previewCount()).toBe(0);
		});

		it("answers 401 and clears the cookie once the participant no longer exists, even with a valid token", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			await postgres.db.delete(participantsTable).where(eq(participantsTable.id, sam.participantId));

			const res = await preview(sam.cookie, maths.id, fresh());

			expectJsonError(res, 401, NOT_JOINED);
			expect(clearedCookie(res, PARTICIPANT_COOKIE_NAME)).toBe(true);
			expect(previewer.previewCount()).toBe(0);
		});

		it("refuses a body that does not fit the contract with 400, and a body that is not JSON with 415", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			const bad: object[] = [
				{},
				{ questionId: maths.id },
				{ latex: "x" },
				{ questionId: "not-a-uuid", latex: "x" },
				{ questionId: maths.id, latex: "   " },
				{ questionId: maths.id, latex: "x".repeat(501) },
				{ questionId: maths.id, latex: "x\u0000" },
				{ questionId: maths.id, latex: "x", extra: 1 },
			];

			for (const body of bad) {
				const res = await http(api).post("/api/participants/me/preview").set("Cookie", sam.cookie).send(body);
				expectJsonError(res, 400);
			}
			const notJson = await http(api)
				.post("/api/participants/me/preview")
				.set("Cookie", sam.cookie)
				.set("Content-Type", "text/plain")
				.send("x");

			expectJsonError(notJson, 415);
			expect(previewer.previewCount()).toBe(0);
		});

		it("is never cached by a shared cache, whatever it answers", async () => {
			const ada = await instructor("Ada");
			const { maths, stack, session } = await started(ada);
			const sam = await joined(session);

			const ok = await preview(sam.cookie, maths.id, fresh());
			const closed = await preview(sam.cookie, randomUUID(), fresh());
			const unauthenticated = await http(api).post("/api/participants/me/preview").send({ questionId: stack.id, latex: "x" });

			expect(ok.status).toBe(200);
			expect(closed.status).toBe(409);
			expect(unauthenticated.status).toBe(401);
			for (const res of [ok, closed, unauthenticated]) {
				expect(res.headers["cache-control"]).toBe("no-store");
			}
		});
	});

	describe("A2: only the open question on screen of a live session can be previewed", () => {
		it("answers 409 QUESTION_CLOSED, calling no checker, for a question that is not the one on screen", async () => {
			const ada = await instructor("Ada");
			const { stack, session } = await started(ada);
			const sam = await joined(session);

			const res = await preview(sam.cookie, stack.id, fresh());

			expectJsonError(res, 409, QUESTION_CLOSED);
			expect(previewer.previewCount()).toBe(0);
		});

		it("answers 409 for a question id that exists nowhere", async () => {
			const ada = await instructor("Ada");
			const { session } = await started(ada);
			const sam = await joined(session);

			const res = await preview(sam.cookie, randomUUID(), fresh());

			expectJsonError(res, 409, QUESTION_CLOSED);
			expect(previewer.previewCount()).toBe(0);
		});

		it("answers 409 for another session's open question, and says the same as for a question that does not exist", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const mine = await started(ada);
			const theirs = await started(bob);
			const sam = await joined(mine.session);

			const other = await preview(sam.cookie, theirs.maths.id, fresh());
			const nowhere = await preview(sam.cookie, randomUUID(), fresh());

			expectJsonError(other, 409, QUESTION_CLOSED);
			expect({ status: other.status, type: other.type, body: other.text }).toEqual({
				status: nowhere.status,
				type: nowhere.type,
				body: nowhere.text,
			});
			expect(previewer.previewCount()).toBe(0);
		});

		it("answers 409 between questions, when the session has none on screen", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			parsedSession(await setCurrent(ada, session.id, null));

			const res = await preview(sam.cookie, maths.id, fresh());

			expectJsonError(res, 409, QUESTION_CLOSED);
			expect(previewer.previewCount()).toBe(0);
		});

		it("answers 409 once the instructor has closed the question, which stays on screen", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			await previewed(sam.cookie, maths.id, fresh());
			previewer.use();
			parsedSession(await closeQuestion(ada, session.id, maths.id));

			const res = await preview(sam.cookie, maths.id, fresh());

			expectJsonError(res, 409, QUESTION_CLOSED);
			expect(previewer.previewCount()).toBe(0);
		});

		it("answers 409 once the session has ended, although the participant's token still verifies", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			parsedSession(await endSession(ada, session.id));

			const res = await preview(sam.cookie, maths.id, fresh());

			expectJsonError(res, 409, QUESTION_CLOSED);
			expect(previewer.previewCount()).toBe(0);
		});

		it("answers a question that was closed and is on screen again, the instructor having reopened it, with a preview", async () => {
			const ada = await instructor("Ada");
			const { maths, stack, session } = await started(ada);
			const sam = await joined(session);
			parsedSession(await closeQuestion(ada, session.id, maths.id));
			parsedSession(await setCurrent(ada, session.id, stack.id));

			const res = await preview(sam.cookie, stack.id, fresh());

			expect(res.status, res.text).toBe(200);
		});
	});

	describe("A3: only a type with a checker can be previewed", () => {
		it("answers 400 PREVIEW_NOT_SUPPORTED for the open multiple-choice question, calling no checker", async () => {
			const ada = await instructor("Ada");
			const { mcq, session } = await started(ada);
			const sam = await joined(session);
			parsedSession(await setCurrent(ada, session.id, mcq.id));

			const res = await preview(sam.cookie, mcq.id, fresh());

			expectJsonError(res, 400, PREVIEW_NOT_SUPPORTED);
			expect(previewer.previewCount()).toBe(0);
		});

		it("answers 409 rather than 400 for a closed multiple-choice question: whether it is open comes first", async () => {
			const ada = await instructor("Ada");
			const { mcq, session } = await started(ada);
			const sam = await joined(session);
			parsedSession(await setCurrent(ada, session.id, mcq.id));
			parsedSession(await closeQuestion(ada, session.id, mcq.id));

			const res = await preview(sam.cookie, mcq.id, fresh());

			expectJsonError(res, 409, QUESTION_CLOSED);
		});
	});

	describe("A4: the type and settings come from the version the session pinned, not the head", () => {
		it("previews a STACK question under the answer test it was pinned with after the head changes it", async () => {
			const ada = await instructor("Ada");
			const { maths, stack, session } = await started(ada);
			const sam = await joined(session);
			parsedSession(await setCurrent(ada, session.id, stack.id));
			await postgres.db
				.update(questionsTable)
				.set({ content: { teacherAnswer: "(x-1)(x+1)", answerTest: "EqualComAss", maxGroups: 10 } })
				.where(eq(questionsTable.id, stack.id));
			const latex = fresh();

			await previewed(sam.cookie, stack.id, latex);

			expect(previewer.stack().calls.preview).toEqual([{ latex, settings: { answerTest: "AlgEquiv" } }]);
			expect(previewer.maths().calls.preview).toEqual([]);
			expect(maths.id).not.toBe(stack.id);
		});

		it("previews a maths expression question as one after the head becomes a multiple-choice question", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			await postgres.db
				.update(questionsTable)
				.set({ type: "io.github.m-messer.engageed.mcq", content: { options: [{ id: randomUUID(), text: "A", correct: true }, { id: randomUUID(), text: "B", correct: false }] } })
				.where(eq(questionsTable.id, maths.id));
			const latex = fresh();

			const outcome = await previewed(sam.cookie, maths.id, latex);

			expect(outcome.status).toBe("read");
			expect(previewer.maths().calls.preview).toEqual([{ latex, settings: {} }]);
		});

		it("refuses a multiple-choice question as not previewable after the head becomes a maths question", async () => {
			const ada = await instructor("Ada");
			const { mcq, session } = await started(ada);
			const sam = await joined(session);
			parsedSession(await setCurrent(ada, session.id, mcq.id));
			await postgres.db
				.update(questionsTable)
				.set({ type: "io.github.m-messer.engageed.maths-expression", content: { acceptedAnswers: ["x"], maxGroups: 10 } })
				.where(eq(questionsTable.id, mcq.id));

			const res = await preview(sam.cookie, mcq.id, fresh());

			expectJsonError(res, 400, PREVIEW_NOT_SUPPORTED);
			expect(previewer.previewCount()).toBe(0);
		});
	});

	describe("A5: what the checker made of the answer", () => {
		it("answers read with the read-back, which may differ from what was typed", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			const latex = fresh("2xy");
			previewer.use({ "io.github.m-messer.engageed.maths-expression": { mode: "answer", previews: { [latex]: "2\\cdot x\\cdot y" } } });

			const outcome = await previewed(sam.cookie, maths.id, latex);

			expect(outcome).toEqual({ status: "read", latex: "2\\cdot x\\cdot y" });
			expect(previewer.maths().calls.preview).toEqual([{ latex, settings: {} }]);
		});

		it("answers read for a STACK question from the STACK checker", async () => {
			const ada = await instructor("Ada");
			const { stack, session } = await started(ada);
			const sam = await joined(session);
			parsedSession(await setCurrent(ada, session.id, stack.id));
			const latex = fresh("(x-1)(x+1)+");
			previewer.use({ "io.github.m-messer.engageed.stack": { mode: "answer", previews: { [latex]: "\\left(x-1\\right)\\cdot \\left(x+1\\right)" } } });

			const outcome = await previewed(sam.cookie, stack.id, latex);

			expect(outcome).toEqual({ status: "read", latex: "\\left(x-1\\right)\\cdot \\left(x+1\\right)" });
			expect(previewer.maths().calls.preview).toEqual([]);
		});

		it("answers unreadable with our own sentence when the checker cannot read it", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			previewer.use({ "io.github.m-messer.engageed.maths-expression": { mode: "reject" } });

			const res = await preview(sam.cookie, maths.id, fresh("x^"));

			expect(res.status, res.text).toBe(200);
			expect(previewAnswerResponseSchema.parse(res.body)).toEqual({ status: "unreadable", reason: UNREADABLE_ANSWER });
		});

		it("answers unchecked, not an error, when the checker does not answer in time", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			previewer.use({ "io.github.m-messer.engageed.maths-expression": { mode: "hang" } });

			const res = await preview(sam.cookie, maths.id, fresh());

			expect(res.status, res.text).toBe(200);
			expect(previewAnswerResponseSchema.parse(res.body)).toEqual({ status: "unchecked" });
		});

		it("answers unchecked, not an error, when the checker is unavailable", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			previewer.use({ "io.github.m-messer.engageed.maths-expression": { mode: "fail" } });

			const res = await preview(sam.cookie, maths.id, fresh());

			expect(res.status, res.text).toBe(200);
			expect(previewAnswerResponseSchema.parse(res.body)).toEqual({ status: "unchecked" });
		});

		it("never says whether the answer is right", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			previewer.use({ "io.github.m-messer.engageed.maths-expression": { mode: "answer", results: { "2x+2": { correct: true } } } });

			const res = await preview(sam.cookie, maths.id, "2x+2");

			expect(res.status, res.text).toBe(200);
			expect(Object.keys(res.body).sort()).toEqual(["latex", "status"]);
			expect(res.text).not.toMatch(/correct/i);
			expect(previewer.checkCount()).toBe(0);
		});
	});

	describe("A6: outcomes are cached in Valkey for ten minutes", () => {
		it("answers a second identical preview without asking the checker again", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			const latex = fresh();
			previewer.use({ "io.github.m-messer.engageed.maths-expression": { mode: "answer", previews: { [latex]: "x\\cdot 2" } } });

			const first = await previewed(sam.cookie, maths.id, latex);
			const second = await previewed(sam.cookie, maths.id, latex);

			expect(first).toEqual({ status: "read", latex: "x\\cdot 2" });
			expect(second).toEqual(first);
			expect(previewer.maths().calls.preview).toHaveLength(1);
		});

		it("shares the outcome with another participant of the same session, whitespace around the LaTeX aside", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			const kim = await joined(session, "Kim");
			const latex = fresh();
			previewer.use({ "io.github.m-messer.engageed.maths-expression": { mode: "answer", previews: { [latex]: "x\\cdot 3" } } });

			const first = await previewed(sam.cookie, maths.id, latex);
			const second = await previewed(kim.cookie, maths.id, `  ${latex} \n`);

			expect(second).toEqual(first);
			expect(second).toEqual({ status: "read", latex: "x\\cdot 3" });
			expect(previewer.maths().calls.preview).toHaveLength(1);
		});

		it("does not share the outcome with another session: its identical preview asks the checker", async () => {
			const ada = await instructor("Ada");
			const bob = await instructor("Bob");
			const mine = await started(ada);
			const theirs = await started(bob);
			const sam = await joined(mine.session);
			const kim = await joined(theirs.session, "Kim");
			const latex = fresh();
			previewer.use({ "io.github.m-messer.engageed.maths-expression": { mode: "answer", previews: { [latex]: "x\\cdot 3" } } });

			await previewed(sam.cookie, mine.maths.id, latex);
			const second = await previewed(kim.cookie, theirs.maths.id, latex);

			expect(second).toEqual({ status: "read", latex: "x\\cdot 3" });
			expect(previewer.maths().calls.preview).toHaveLength(2);
		});

		it("does not share an outcome between types or between a type's settings", async () => {
			const ada = await instructor("Ada");
			const { maths, stack, collection, session } = await started(ada);
			const strict = await createQuestion(ada, collection.id, stackInput("Factorise again.", "(x-1)(x+1)", "FacForm"));
			const sam = await joined(session);
			const latex = fresh();

			await previewed(sam.cookie, maths.id, latex);
			parsedSession(await setCurrent(ada, session.id, stack.id));
			await previewed(sam.cookie, stack.id, latex);
			parsedSession(await setCurrent(ada, session.id, strict.id));
			await previewed(sam.cookie, strict.id, latex);

			expect(previewer.maths().calls.preview).toHaveLength(1);
			expect(previewer.stack().calls.preview.map(({ settings }) => settings.answerTest)).toEqual(["AlgEquiv", "FacForm"]);
		});

		it("caches an unreadable outcome too", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			const latex = fresh("x^");
			previewer.use({ "io.github.m-messer.engageed.maths-expression": { mode: "reject" } });

			const first = await previewed(sam.cookie, maths.id, latex);
			const second = await previewed(sam.cookie, maths.id, latex);

			expect(first).toEqual({ status: "unreadable", reason: UNREADABLE_ANSWER });
			expect(second).toEqual(first);
			expect(previewer.maths().calls.preview).toHaveLength(1);
		});

		it("never caches unchecked: the checker may be back by the next preview", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			const latex = fresh();
			previewer.use({ "io.github.m-messer.engageed.maths-expression": { mode: "fail" } });
			const before = await previewKeys();

			const down = await previewed(sam.cookie, maths.id, latex);
			const keysWhileDown = await previewKeys();
			previewer.use({ "io.github.m-messer.engageed.maths-expression": { mode: "answer", previews: { [latex]: "x\\cdot 4" } } });
			const back = await previewed(sam.cookie, maths.id, latex);

			expect(down).toEqual({ status: "unchecked" });
			expect(keysWhileDown).toEqual(before);
			expect(back).toEqual({ status: "read", latex: "x\\cdot 4" });
			expect(previewer.maths().calls.preview).toHaveLength(1);
		});

		it("keeps one key under engageed:preview: that is a SHA-256 and holds none of the LaTeX, for ten minutes", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			const latex = fresh("secretanswer");
			const before = await previewKeys();

			await previewed(sam.cookie, maths.id, latex);
			await previewed(sam.cookie, maths.id, ` ${latex} `);

			const added = (await previewKeys()).filter((key) => !before.includes(key));
			expect(added).toHaveLength(1);
			expect(added[0]).toMatch(CACHE_KEY);
			expect(added[0]).not.toContain(latex);
			const ttl = await redis.ttl(added[0]);
			expect(ttl).toBeGreaterThan(CACHE_TTL_SECONDS - 15);
			expect(ttl).toBeLessThanOrEqual(CACHE_TTL_SECONDS);
		});

		it("treats a cache that fails as a miss and still answers, each time", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			const latex = fresh();
			previewer.use({ "io.github.m-messer.engageed.maths-expression": { mode: "answer", previews: { [latex]: "x\\cdot 5" } } });
			const before = await previewKeys();

			const first = await previewed(sam.cookie, maths.id, latex, uncached);
			const second = await previewed(sam.cookie, maths.id, latex, uncached);

			expect(first).toEqual({ status: "read", latex: "x\\cdot 5" });
			expect(second).toEqual(first);
			expect(previewer.maths().calls.preview).toHaveLength(2);
			expect(await previewKeys()).toEqual(before);
		});

		it("does not use the cache to skip the question's state: a closed question is 409 although its LaTeX is cached", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			const latex = fresh();
			await previewed(sam.cookie, maths.id, latex);
			parsedSession(await closeQuestion(ada, session.id, maths.id));

			const res = await preview(sam.cookie, maths.id, latex);

			expectJsonError(res, 409, QUESTION_CLOSED);
		});
	});

	describe("A7: a participant may only ask for so many previews", () => {
		it("answers 429 TOO_MANY_PREVIEWS with Retry-After beyond the limit, calling no checker for it", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);

			const allowed = [];
			for (let index = 0; index < LIMIT; index += 1) {
				allowed.push((await preview(sam.cookie, maths.id, fresh(), limited)).status);
			}
			const refused = await preview(sam.cookie, maths.id, fresh(), limited);

			expect(allowed).toEqual([200, 200, 200]);
			expectJsonError(refused, 429, TOO_MANY_PREVIEWS);
			const retryAfter = Number(refused.headers["retry-after"]);
			expect(retryAfter).toBeGreaterThanOrEqual(1);
			expect(retryAfter).toBeLessThanOrEqual(60);
			expect(previewer.previewCount()).toBe(LIMIT);
		});

		it("counts cached previews, and refused ones do not reach the checker or the cache", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			const latex = fresh();

			for (let index = 0; index < LIMIT; index += 1) {
				await previewed(sam.cookie, maths.id, latex, limited);
			}
			const refused = await preview(sam.cookie, maths.id, latex, limited);

			expectJsonError(refused, 429, TOO_MANY_PREVIEWS);
			expect(previewer.previewCount()).toBe(1);
		});

		it("counts each participant on its own, and the count survives a second replica", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			const kim = await joined(session, "Kim");
			for (let index = 0; index < LIMIT; index += 1) {
				await preview(sam.cookie, maths.id, fresh(), limited);
			}

			const kimsFirst = await preview(kim.cookie, maths.id, fresh(), limited);
			// The same Valkey counts it, on whichever replica asks.
			const onTheOther = await preview(sam.cookie, maths.id, fresh(), limitedTwin);

			expect(kimsFirst.status).toBe(200);
			expect(onTheOther.status).toBe(429);
		});

		it("leaves answering alone: a participant out of previews can still send an answer", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			const statuses = [];
			for (let index = 0; index < LIMIT + 1; index += 1) {
				statuses.push((await preview(sam.cookie, maths.id, fresh(), limited)).status);
			}
			expect(statuses).toEqual([200, 200, 200, 429]);

			const res = await http(limited)
				.put("/api/participants/me/response")
				.set("Cookie", sam.cookie)
				.send({ questionId: maths.id, answer: { type: "io.github.m-messer.engageed.maths-expression", latex: "x+x" } });

			expect(res.status, res.text).toBe(200);
		});

		it("does not count a request that fails validation, and the window is the contract's: the counter expires with it", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			for (let index = 0; index < LIMIT; index += 1) {
				await http(limited).post("/api/participants/me/preview").set("Cookie", sam.cookie).send({ questionId: maths.id, latex: "" }).expect(400);
			}

			const res = await preview(sam.cookie, maths.id, fresh(), limited);

			expect(res.status, res.text).toBe(200);
			const counters = await redis.keys(`${keyPrefix}preview:participant:${sam.participantId}`);
			expect(counters).toHaveLength(1);
			const ttl = await redis.ttl(counters[0]);
			expect(ttl).toBeGreaterThan(0);
			expect(ttl).toBeLessThanOrEqual(60);
		});
	});

	describe("A8: a preview changes nothing", () => {
		it("leaves the stored answer, its check and its revision as they were, and queues nothing", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			const sent = await http(api)
				.put("/api/participants/me/response")
				.set("Cookie", sam.cookie)
				.send({ questionId: maths.id, answer: { type: "io.github.m-messer.engageed.maths-expression", latex: "x+x" } });
			expect(sent.status, sent.text).toBe(200);
			const before = await storedResponses(maths.id);
			enqueued.length = 0;
			jobs.jobs.length = 0;

			await previewed(sam.cookie, maths.id, fresh());
			await previewed(sam.cookie, maths.id, "x+x");

			expect(await storedResponses(maths.id)).toEqual(before);
			expect(enqueued).toEqual([]);
			expect(jobs.jobs).toEqual([]);
		});

		it("stores no response for a participant who only previews", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);

			await previewed(sam.cookie, maths.id, fresh());
			await previewed(sam.cookie, maths.id, fresh());

			expect(await storedResponses(maths.id)).toEqual([]);
			expect(enqueued).toEqual([]);
			expect(jobs.jobs).toEqual([]);
		});

		it("makes no results job and no evaluate job even when the preview is refused or unchecked", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			previewer.use({ "io.github.m-messer.engageed.maths-expression": { mode: "fail" } });

			const unchecked = await preview(sam.cookie, maths.id, fresh());
			const refused = await preview(sam.cookie, randomUUID(), fresh());

			expect([unchecked.status, unchecked.body]).toEqual([200, { status: "unchecked" }]);
			expect(refused.status).toBe(409);
			expect(await storedResponses(maths.id)).toEqual([]);
			expect(enqueued).toEqual([]);
			expect(jobs.jobs).toEqual([]);
		});
	});

	describe("A9: the preview route has a facade of its own", () => {
		it("previews through the preview facade only: the authoring facade is never asked", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);
			const authoringChecks = authoring.callCount();
			const authoringPreviewsBefore = authoringPreviews.previews();

			await previewed(sam.cookie, maths.id, fresh());

			expect(previewer.previewCount()).toBe(1);
			expect(authoring.callCount()).toBe(authoringChecks);
			expect(authoringPreviews.previews()).toBe(authoringPreviewsBefore);
		});

		it("saves a question through the authoring facade only: the preview facade is never asked, for a preview or a check", async () => {
			const ada = await instructor("Ada");
			const collection = await createCollection(ada);
			const checksBefore = authoring.callCount();
			const previewsBefore = authoringPreviews.previews();

			await createQuestion(ada, collection.id, mathsExpressionInput("Simplify", ["2x+2"]));
			await createQuestion(ada, collection.id, stackInput("Factorise", "(x-1)(x+1)", "AlgEquiv"));

			expect(authoring.callCount()).toBeGreaterThan(checksBefore);
			expect(authoringPreviews.previews()).toBe(previewsBefore);
			expect(previewer.previewCount()).toBe(0);
			expect(previewer.checkCount()).toBe(0);
		});

		it("never calls a checker to check an answer: sending one asks the preview facade for nothing", async () => {
			const ada = await instructor("Ada");
			const { maths, session } = await started(ada);
			const sam = await joined(session);

			const res = await http(api)
				.put("/api/participants/me/response")
				.set("Cookie", sam.cookie)
				.send({ questionId: maths.id, answer: { type: "io.github.m-messer.engageed.maths-expression", latex: "x+x" } });

			expect(res.status, res.text).toBe(200);
			expect(previewer.previewCount()).toBe(0);
			expect(previewer.checkCount()).toBe(0);
		});
	});
});
