import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";
import type { AnswerEnvelope as Answer, ResultsJob } from "@engageed/shared";
import { type schema } from "@engageed/db";
import type { ParticipantClaims } from "../../src/services/participant-tokens";

/*
 * F8 "responses", API slice: the seams the acceptance tests build the API
 * from. The implementation must export exactly these (names and shapes),
 * because the tests wire the app the way src/index.ts will:
 *
 *   // apps/api/src/services/responses.ts
 *   export function createResponseStore(db: NodePgDatabase<typeof schema>): ResponseStore;
 *   // Thrown by `submit` when the question is not the open question of the
 *   // participant's live session (ADR-009); the route answers 409 QUESTION_CLOSED.
 *   export class QuestionClosedError extends Error {}
 *   // ResponseStore's shape is the implementer's, except that
 *   //   submit(claims: ParticipantClaims, questionId: string, answer: Answer): Promise<{ answer: Answer; updatedAt: ... }>
 *   // which the race test calls directly, with a parsed answer, and which
 *   // either stores the answer or throws QuestionClosedError.
 *
 *   // apps/api/src/services/results-queue.ts
 *   // `queue` is a BullMQ Queue on RESULTS_QUEUE_NAME in src/index.ts; the
 *   // tests pass anything with `add`. `notify` INCRs resultsSeqKey (with
 *   // RESULTS_KEY_TTL_SECONDS) on `redis`, then adds a job whose data is
 *   // { sessionId, questionId, seq } with { delay: batchMs }. `version` reads
 *   // that counter (0 when it does not exist). A Valkey failure in either
 *   // rejects with DependencyUnavailableError.
 *   export function createResultsQueue(redis: Redis, queue: ResultsJobQueue, options?: { batchMs?: number }): ResultsQueue;
 *
 *   // apps/api/src/routes/participants.ts: createParticipantsRouter also takes
 *   //   responses: ResponseStore; resultsQueue: ResultsQueue;
 *   //   limits.responseMaxPerParticipant, limits.responseWindowSeconds
 *   // and serves GET /me/question and PUT /me/response. The rate limit's
 *   // key is `${keyPrefix}respond:participant:<participantId>`.
 *
 *   // apps/api/src/routes/sessions.ts: createSessionsRouter also takes
 *   //   responses: ResponseStore; resultsQueue: ResultsQueue;
 *   // and serves GET /:sessionId/questions/:questionId/results.
 *
 * Loaded dynamically so that, before the modules exist, each test fails on
 * the behaviour it checks rather than the whole file failing to import.
 */

/** Opaque to the tests, except `submit`, which the race test calls. */
export type ResponseStore = {
	submit?(claims: ParticipantClaims, questionId: string, answer: Answer): Promise<unknown>;
};

export type ResultsQueue = {
	notify(sessionId: string, questionId: string): Promise<void>;
	version(sessionId: string, questionId: string): Promise<number>;
};

/** The part of a BullMQ Queue the producer uses. */
export type ResultsJobQueue = {
	add(name: string, data: ResultsJob, options?: { delay?: number }): Promise<unknown>;
};

export type ResponseSeams = {
	createResponseStore(db: NodePgDatabase<typeof schema>): ResponseStore;
	createResultsQueue(redis: Redis, queue: ResultsJobQueue, options?: { batchMs?: number }): ResultsQueue;
	QuestionClosedError: new (...args: never[]) => Error;
};

const loadErrors: Record<string, string> = {};

async function load(path: string): Promise<Record<string, unknown>> {
	try {
		return (await import(/* @vite-ignore */ path)) as Record<string, unknown>;
	} catch (error) {
		loadErrors[path] = String(error);
		return {};
	}
}

function pick<T>(module: Record<string, unknown>, name: string, path: string, fallback: T): T {
	if (typeof module[name] === "function") {
		return module[name] as T;
	}
	loadErrors[`${path}#${name}`] ??= `${path} does not export a function ${name}`;
	return fallback;
}

const STORE_PATH = "../../src/services/responses";
const QUEUE_PATH = "../../src/services/results-queue";

/** A class no error is an instance of, until the real one exists. */
class MissingQuestionClosedError extends Error {}

/** The F8 seams, or stand-ins that do nothing for any that do not exist yet. */
export async function loadResponseSeams(): Promise<ResponseSeams> {
	const [store, queue] = await Promise.all([load(STORE_PATH), load(QUEUE_PATH)]);
	return {
		createResponseStore: pick(store, "createResponseStore", STORE_PATH, () => ({})),
		createResultsQueue: pick(queue, "createResultsQueue", QUEUE_PATH, () => ({
			notify: async () => undefined,
			version: async () => 0,
		})),
		QuestionClosedError: pick(store, "QuestionClosedError", STORE_PATH, MissingQuestionClosedError),
	};
}

export function responseSeamProblems(): string[] {
	return Object.entries(loadErrors).map(([where, why]) => `${where}: ${why}`);
}

/** A stand-in for the BullMQ queue that keeps every job it is given; `failing` makes `add` reject. */
export function createRecordingJobQueue() {
	const jobs: { name: string; data: ResultsJob; options?: { delay?: number } }[] = [];
	const queue: ResultsJobQueue & { jobs: typeof jobs; failing: Error | undefined } = {
		jobs,
		failing: undefined,
		async add(name, data, options) {
			if (queue.failing) {
				throw queue.failing;
			}
			jobs.push({ name, data, options });
			return { id: String(jobs.length) };
		},
	};
	return queue;
}

/** A results queue for tests that never answer a question. */
export const unusedResultsQueue: ResultsQueue = {
	notify: () => Promise.reject(new Error("unused")),
	version: () => Promise.reject(new Error("unused")),
};

/** The answers and previews limits the tests run with unless they say otherwise. */
export const TEST_RESPONSE_LIMITS = {
	responseMaxPerParticipant: 1000,
	responseWindowSeconds: 60,
	previewMaxPerParticipant: 1000,
	previewWindowSeconds: 60,
};
