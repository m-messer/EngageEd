import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";
import type { CheckerFacade } from "@engageed/checkers";
import type { schema } from "@engageed/db";
import type { ResultsJob } from "@engageed/shared";

/*
 * F12 "maths input", slice 3 (evaluate): the seams the acceptance tests build
 * the worker's answer checks from (ADR-013). The implementation must export
 * these from apps/worker/src/evaluate.ts, with these shapes:
 *
 * - createEvaluateProcessor(deps) returns the processor of one evaluate job.
 *   `deps.database` is a Drizzle database over the shared schema, through
 *   which it reads the response and the version its session pins and writes
 *   the evaluation; `deps.facade` is the checker facade (ADR-012);
 *   `deps.notifyResults(sessionId, questionId)` increments the question's
 *   results `seq` and queues a tally, as the API does after an answer
 *   (ADR-009); `deps.log` is optional. The processor takes the job's data,
 *   which it parses with evaluateJobSchema, and whether this is the job's
 *   last attempt, which decides whether an unavailable checker fails the job
 *   for BullMQ to retry or is stored as failed/unavailable.
 * - createResultsNotifier(redis, queue) is the real `notifyResults`: it
 *   increments resultsSeqKey with RESULTS_KEY_TTL_SECONDS on `redis` and adds
 *   a job whose data is { sessionId, questionId, seq } to `queue`, a BullMQ
 *   queue on RESULTS_QUEUE_NAME (here anything with `add`).
 *
 * The shapes are written out here rather than imported, since the module
 * does not exist yet. It is loaded dynamically so that, before it exists,
 * each test fails on the behaviour it checks rather than the file failing to
 * import.
 */

export type NotifyResults = (sessionId: string, questionId: string) => Promise<void>;

export type EvaluateProcessorDeps = {
	database: NodePgDatabase<typeof schema>;
	facade: CheckerFacade;
	notifyResults: NotifyResults;
	log?: (message: string) => void;
};

export type EvaluateAttempt = { finalAttempt: boolean };

export type EvaluateProcessor = (data: unknown, attempt: EvaluateAttempt) => Promise<void>;

export type ResultsJobQueue = { add(name: string, data: ResultsJob, options?: object): Promise<unknown> };

export type EvaluateSeams = {
	createEvaluateProcessor(deps: EvaluateProcessorDeps): EvaluateProcessor;
	createResultsNotifier(redis: Redis, queue: ResultsJobQueue): NotifyResults;
};

const EVALUATE_PATH = "../../src/evaluate";

const loadErrors: Record<string, string> = {};

function missing(name: string) {
	return () => {
		throw new Error(loadErrors[`${EVALUATE_PATH}#${name}`] ?? `${EVALUATE_PATH} does not export ${name}`);
	};
}

/** The seams, or stand-ins that throw, naming what is missing, for any that do not exist yet. */
export async function loadEvaluateSeams(): Promise<EvaluateSeams> {
	let loaded: Record<string, unknown> = {};
	try {
		loaded = (await import(/* @vite-ignore */ EVALUATE_PATH)) as Record<string, unknown>;
	} catch (error) {
		loadErrors[EVALUATE_PATH] = String(error);
	}
	const pick = <Seam>(name: string): Seam => {
		if (typeof loaded[name] === "function") {
			return loaded[name] as Seam;
		}
		loadErrors[`${EVALUATE_PATH}#${name}`] ??= `${EVALUATE_PATH} does not export a function ${name}`;
		return missing(name) as Seam;
	};
	return {
		createEvaluateProcessor: pick("createEvaluateProcessor"),
		createResultsNotifier: pick("createResultsNotifier"),
	};
}

/** Why each seam did not load, for one clear failure instead of many puzzling ones. */
export function evaluateSeamProblems(): string[] {
	return Object.entries(loadErrors).map(([where, why]) => `${where}: ${why}`);
}
