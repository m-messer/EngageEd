import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";
import {
	type CheckerFacade,
	CheckerRejectedError,
	CheckerTimeoutError,
	CheckerUnavailableError,
	type CheckResult,
} from "@engageed/checkers";
import { questionVersions, responses, type schema, touchUpdatedAt } from "@engageed/db";
import {
	type AnswerEvaluation,
	DEFAULT_RESULTS_BATCH_MS,
	evaluateJobSchema,
	RESULTS_JOB_NAME,
	RESULTS_KEY_TTL_SECONDS,
	type ResultsJob,
	resultsJobOptions,
	type ResultsJobOptions,
	resultsSeqKey,
} from "@engageed/shared";
import { checkedTypes, isCheckedType } from "./checked-types";

/*
 * Answer checks (ADR-013): checks one stored answer through the checker
 * facade (ADR-012), against the version its session pins, and stores the
 * check only while the answer is still the one checked. The processor takes
 * its database, facade and notifier as arguments so tests can call it
 * directly.
 */

/** Increments the question's results `seq` and queues a tally, as the API does after an answer (ADR-009). */
export type NotifyResults = (sessionId: string, questionId: string) => Promise<void>;

export type EvaluateProcessorDeps = {
	database: NodePgDatabase<typeof schema>;
	facade: CheckerFacade;
	notifyResults: NotifyResults;
	log?: (message: string) => void;
};

/** Whether this run is the job's last attempt, after which BullMQ gives up on it. */
export type EvaluateAttempt = { finalAttempt: boolean };

/**
 * Checks one evaluate job; `data` is the job's data (evaluateJobSchema).
 * Ends without a check when the response is gone, its revision is not the
 * job's or its type has no checker. When the revision already has a stored
 * check, from an attempt whose tally failed, it only queues the tally. A stored question or answer that no
 * longer parses, a timeout or a rejection is stored as a failure at once.
 * An unavailable checker rejects, for BullMQ to retry, except on the last
 * attempt, which stores failed/unavailable. After a write that landed it
 * queues one tally. Rejects too when the data does not parse or Postgres or
 * Valkey fails; a retry is safe, since the write is conditional on the
 * revision.
 */
export function createEvaluateProcessor({ database, facade, notifyResults, log = console.log }: EvaluateProcessorDeps) {
	return async (data: unknown, { finalAttempt }: EvaluateAttempt): Promise<void> => {
		const { sessionId, questionId, responseId, revision } = evaluateJobSchema.parse(data);
		// The version the response names is the one its session pins (ADR-010).
		const [stored] = await database
			.select({
				answer: responses.answer,
				revision: responses.answerRevision,
				evaluation: responses.evaluation,
				type: questionVersions.type,
				content: questionVersions.content,
			})
			.from(responses)
			.innerJoin(questionVersions, eq(questionVersions.id, responses.questionVersionId))
			.where(and(eq(responses.id, responseId), eq(responses.sessionId, sessionId), eq(responses.questionId, questionId)));
		if (stored === undefined || stored.revision !== revision) {
			// A newer answer replaced this one, and has its own job.
			return;
		}
		if (stored.evaluation !== null) {
			// An earlier attempt stored this revision's check and failed to queue
			// its tally; checking again could overwrite it with a worse result.
			await notifyResults(sessionId, questionId);
			return;
		}
		if (!isCheckedType(stored.type)) {
			log(`evaluate: a ${stored.type} answer has no checker; job skipped`);
			return;
		}
		const request = checkedTypes[stored.type](stored.content, stored.answer);
		let evaluation: AnswerEvaluation;
		if (request === undefined) {
			// Stored as could not check, never left checking; its value is never logged.
			log(`evaluate: a stored ${stored.type} question or answer does not parse; stored as rejected`);
			evaluation = { status: "failed", reason: "rejected" };
		} else {
			try {
				evaluation = evaluated(await facade.check(stored.type, request));
			} catch (error) {
				evaluation = failure(error, finalAttempt);
			}
		}
		const written = await database
			.update(responses)
			.set({ evaluation, updatedAt: touchUpdatedAt(responses) })
			.where(and(eq(responses.id, responseId), eq(responses.answerRevision, revision)))
			.returning({ id: responses.id });
		if (written.length === 0) {
			// A newer answer arrived during the check; the check is dropped.
			return;
		}
		// After the write, so a tally at the new seq reads it (ADR-009).
		await notifyResults(sessionId, questionId);
	};
}

/** A check that gave a verdict. Grouping is not built yet, so the answer joins no group. */
function evaluated({ correct, responseLatex }: CheckResult): AnswerEvaluation {
	return { status: "evaluated", correct, groupId: null, latex: responseLatex ?? null };
}

/**
 * The stored failure for what the facade threw, or the error again when the
 * job should fail for BullMQ to retry it: an unavailable checker before the
 * last attempt, or anything that is not a checker's failure.
 */
function failure(error: unknown, finalAttempt: boolean): AnswerEvaluation {
	if (error instanceof CheckerTimeoutError) {
		// A hung checker would hang again, so it is not retried.
		return { status: "failed", reason: "timeout" };
	}
	if (error instanceof CheckerRejectedError) {
		return { status: "failed", reason: "rejected" };
	}
	if (error instanceof CheckerUnavailableError && finalAttempt) {
		return { status: "failed", reason: "unavailable" };
	}
	throw error;
}

/** The part of a BullMQ Queue (on RESULTS_QUEUE_NAME) the notifier uses. */
export type ResultsJobQueue = {
	add(name: string, data: ResultsJob, options?: ResultsJobOptions): Promise<unknown>;
};

/**
 * The real `notifyResults`: increments resultsSeqKey on `redis` and queues a
 * tally carrying the new value on `queue`, with the API's job options.
 */
export function createResultsNotifier(redis: Redis, queue: ResultsJobQueue): NotifyResults {
	return async (sessionId, questionId) => {
		const key = resultsSeqKey(sessionId, questionId);
		// One transaction, so the counter never outlives its TTL's reset.
		const replies = await redis.multi().incr(key).expire(key, RESULTS_KEY_TTL_SECONDS).exec();
		const [incremented, expired] = replies ?? [];
		const problem = incremented?.[0] ?? expired?.[0] ?? (replies ? undefined : new Error("transaction aborted"));
		if (problem) {
			throw problem;
		}
		const seq = Number(incremented?.[1]);
		await queue.add(RESULTS_JOB_NAME, { sessionId, questionId, seq }, resultsJobOptions(DEFAULT_RESULTS_BATCH_MS));
	};
}
