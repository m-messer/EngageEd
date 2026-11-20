import type { Pool } from "pg";
import type { Redis } from "ioredis";
import type { QuestionResults } from "@engageed/shared";

/*
 * F8 "responses", worker slice: the seams the acceptance tests build the
 * worker from (ADR-009). The implementation must export exactly these
 * (names and shapes):
 *
 *   // apps/worker/src/results.ts
 *
 *   // Tallies one results job. `data` is the BullMQ job's data, exactly
 *   // { sessionId, questionId, seq } (resultsJobSchema); the job's name is
 *   // not read. Rejects, without touching `db`, `counters` or `emit`, when
 *   // the data does not parse. Otherwise runs the seq/done algorithm:
 *   //   1. counters.done(); if done >= seq, resolves having read nothing else;
 *   //   2. v = counters.seq(), before any `db` call;
 *   //   3. db.question() and db.answers(), then summariseResponses;
 *   //   4. emit(sessionInstructorRoom(sessionId), "session:results", results)
 *   //      once, with version v;
 *   //   5. counters.markDone(v).
 *   // A stored answer that does not parse with answerSchema is left out and
 *   // logged without its value. A `db` failure rejects the promise (so BullMQ
 *   // retries the job) and nothing is emitted or marked done.
 *   export function createResultsProcessor(deps: {
 *     db: ResultsDatabase;
 *     counters: ResultsCounters;
 *     emit: ResultsEmit;
 *     log?: (message: string) => void;
 *   }): (data: unknown) => Promise<void>;
 *
 *   // The two raw, parameterised reads on a pg Pool (no Drizzle schema).
 *   export function createResultsDatabase(pool: Pool): ResultsDatabase;
 *
 *   // The counters on Valkey under resultsSeqKey/resultsDoneKey. markDone
 *   // sets done = max(done, version) atomically (a Lua script) and gives the
 *   // key RESULTS_KEY_TTL_SECONDS.
 *   export function createResultsCounters(redis: Redis): ResultsCounters;
 *
 *   // apps/worker/src/worker.ts: startWorker also takes
 *   //   results?: { pool: Pool; redis: Redis; concurrency: number }
 *   // and with it starts a BullMQ Worker on RESULTS_QUEUE_NAME over
 *   // `connection` (concurrency `concurrency`) whose processor is
 *   // createResultsProcessor over createResultsDatabase(pool),
 *   // createResultsCounters(redis) and a @socket.io/redis-emitter on `redis`.
 *   // `ready` also waits for the BullMQ worker. stop() closes the BullMQ
 *   // worker, then ends the pool, then quits `redis` and `connection`.
 *
 *   // apps/worker/src/config.ts: loadConfig also returns
 *   //   databaseUrl (DATABASE_URL, default the compose Postgres on localhost)
 *   //   resultsConcurrency (RESULTS_CONCURRENCY, integer >= 1, default 4)
 *
 * Loaded dynamically so that, before the modules exist, each test fails on
 * the behaviour it checks rather than the whole file failing to import.
 */

/** A question as stored: its `type` and its raw `content` column. */
export type StoredQuestion = { type: string; content: unknown };

export type ResultsDatabase = {
	/** The question, if it is one of the session's collection's questions; else null. */
	question(sessionId: string, questionId: string): Promise<StoredQuestion | null>;
	/** Every stored `answer` to the question in that session, unparsed. */
	answers(sessionId: string, questionId: string): Promise<unknown[]>;
};

export type ResultsCounters = {
	/** The `done` counter, 0 when it does not exist. */
	done(sessionId: string, questionId: string): Promise<number>;
	/** The `seq` counter, 0 when it does not exist. */
	seq(sessionId: string, questionId: string): Promise<number>;
	/** done = max(done, version), atomically. */
	markDone(sessionId: string, questionId: string, version: number): Promise<void>;
};

export type ResultsEmit = (room: string, event: "session:results", results: QuestionResults) => void;

export type ResultsProcessorDeps = {
	db: ResultsDatabase;
	counters: ResultsCounters;
	emit: ResultsEmit;
	log?: (message: string) => void;
};

/** The part of an ioredis client the worker's existing seam takes. */
export type WorkerConnection = { ping(): Promise<unknown>; quit(): Promise<unknown>; disconnect(): void };

export type StartWorkerOptions = {
	connection: WorkerConnection;
	log?: (message: string) => void;
	results?: { pool: Pool; redis: Redis; concurrency: number };
};

export type StartedWorker = { ready: Promise<void>; stop(): Promise<void> };

export type ResultsSeams = {
	createResultsProcessor(deps: ResultsProcessorDeps): (data: unknown) => Promise<void>;
	createResultsDatabase(pool: Pool): ResultsDatabase;
	createResultsCounters(redis: Redis): ResultsCounters;
	startWorker(options: StartWorkerOptions): StartedWorker;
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

const RESULTS_PATH = "../../src/results";
const WORKER_PATH = "../../src/worker";

const missing = (name: string) => () => {
	throw new Error(`${RESULTS_PATH} does not export ${name} yet`);
};

/** The F8 seams, or stand-ins that do nothing for any that do not exist yet. */
export async function loadResultsSeams(): Promise<ResultsSeams> {
	const [results, worker] = await Promise.all([load(RESULTS_PATH), load(WORKER_PATH)]);
	return {
		// A processor that does nothing: every test then fails on what it expected to happen.
		createResultsProcessor: pick(results, "createResultsProcessor", RESULTS_PATH, () => async () => undefined),
		createResultsDatabase: pick(results, "createResultsDatabase", RESULTS_PATH, missing("createResultsDatabase")),
		createResultsCounters: pick(results, "createResultsCounters", RESULTS_PATH, missing("createResultsCounters")),
		startWorker: pick(worker, "startWorker", WORKER_PATH, missing("startWorker")),
	};
}

/** Why each seam did not load, for one clear failure instead of many puzzling ones. */
export function resultsSeamProblems(): string[] {
	return Object.entries(loadErrors).map(([where, why]) => `${where}: ${why}`);
}
