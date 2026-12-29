import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";
import {
	type CheckedQuestionType,
	type CheckerFacade,
	CheckerRejectedError,
	CheckerTimeoutError,
	CheckerUnavailableError,
	type CheckRequest,
	type CheckResult,
} from "@engageed/checkers";
import { questionVersions, responses, type schema, touchUpdatedAt } from "@engageed/db";
import {
	type AnswerEvaluation,
	DEFAULT_RESULTS_BATCH_MS,
	evaluateJobSchema,
	MAX_ANSWER_GROUPS,
	RESULTS_JOB_NAME,
	RESULTS_KEY_TTL_SECONDS,
	type ResultsJob,
	resultsJobOptions,
	type ResultsJobOptions,
	resultsSeqKey,
} from "@engageed/shared";
import { callPlugin, PluginFailedError } from "@engageed/plugin-host";
import { groupAnswer, type GroupScope, identicalEvaluation } from "./groups";
import { installedRegistry, readsContentOf, type ServerRegistry } from "./registry";

/*
 * Answer checks (ADR-013): checks one stored answer through the checker
 * facade (ADR-012), against the version its session pins, and stores the
 * check, with the group of equivalent answers it joined, only while the
 * answer is still the one checked. The processor takes its database, facade
 * and notifier as arguments so tests can call it directly.
 */

/** Increments the question's results `seq` and queues a tally, as the API does after an answer (ADR-009). */
export type NotifyResults = (sessionId: string, questionId: string) => Promise<void>;

export type EvaluateProcessorDeps = {
	database: NodePgDatabase<typeof schema>;
	facade: CheckerFacade;
	notifyResults: NotifyResults;
	log?: (message: string) => void;
	/** The most groups one question has in one session, seeds included; MAX_ANSWER_GROUPS unless tests lower it. */
	maxAnswerGroups?: number;
	/** The time one job may spend on its checker calls, in milliseconds; DEFAULT_EVALUATE_JOB_BUDGET_MS when not given. */
	jobBudgetMs?: number;
	/** The installed plugins every type-dependent step goes through; the registry of the bundled `PLUGINS` when left out. */
	registry?: ServerRegistry;
	/**
	 * Reads the installed plugins again (ADR-016). A job that lacks its
	 * question's plugin, or one that reads its content, does so once before it
	 * is skipped. Left out, the plugins never change.
	 */
	catchUp?: () => Promise<void>;
};

/** The time one evaluate job may spend on its checker calls unless configured otherwise (ADR-013, "Bounds"). */
export const DEFAULT_EVALUATE_JOB_BUDGET_MS = 20_000;

/** Whether this run is the job's last attempt, after which BullMQ gives up on it. */
export type EvaluateAttempt = { finalAttempt: boolean };

/**
 * Checks one evaluate job; `data` is the job's data (evaluateJobSchema).
 * Ends without a check when the response is gone, its revision is not the
 * job's or its type has no checker. When the revision already has a stored
 * check, from an attempt whose tally failed, it only queues the tally. An
 * answer to the question in the session with the same LaTeX, but for
 * whitespace, gives its check with no checker call when identicalEvaluation
 * finds one it may copy. Otherwise a check is
 * grouped with groupAnswer; a comparison that times out or is rejected, or
 * is unavailable on the last attempt, keeps the check with no group
 * ("Other"), as does a job whose budget, `jobBudgetMs` from the start of the
 * job, is spent before a comparison. A stored question or answer that no
 * longer parses, a timeout or a rejection is stored as a failure at once.
 * An unavailable checker, or a plugin that cannot say what to check, rejects,
 * for BullMQ to retry, except on the last attempt, which stores
 * failed/unavailable. With `catchUp`, a job that still lacks a plugin that
 * checks its question once it has caught up is skipped, its answer stored as
 * failed/unavailable rather than left checking. After a write that landed it
 * queues one tally. Rejects too when the data does not parse or Postgres or
 * Valkey fails; a retry is safe, since the write is conditional on the
 * revision.
 */
export function createEvaluateProcessor({
	database,
	facade,
	notifyResults,
	log = console.log,
	maxAnswerGroups = MAX_ANSWER_GROUPS,
	jobBudgetMs = DEFAULT_EVALUATE_JOB_BUDGET_MS,
	registry = installedRegistry(),
	catchUp,
}: EvaluateProcessorDeps) {
	return async (data: unknown, { finalAttempt }: EvaluateAttempt): Promise<void> => {
		const budgetEnds = performance.now() + jobBudgetMs;
		const budgetSpent = () => performance.now() >= budgetEnds;
		const { sessionId, questionId, responseId, revision } = evaluateJobSchema.parse(data);
		// The version the response names is the one its session pins (ADR-010).
		const [stored] = await database
			.select({
				answer: responses.answer,
				revision: responses.answerRevision,
				collectionId: responses.collectionId,
				questionVersionId: responses.questionVersionId,
				evaluation: responses.evaluation,
				type: questionVersions.type,
				contentVersion: questionVersions.contentVersion,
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
		/** Stores the check only while the answer is still the job's revision, then queues one tally. */
		const store = async (evaluation: AnswerEvaluation): Promise<void> => {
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
		// An older version of the plugin may have had no checker, and only an answer that has one is queued.
		const isChecked = () => registry.isChecked(stored.type) && readsContentOf(registry, stored);
		if (catchUp !== undefined && !isChecked()) {
			await catchUp();
			if (!isChecked()) {
				// Stored as unavailable, since nothing queues the check again once the
				// plugin returns; not a verdict, so the same answer sent again is checked again.
				log(`evaluate: no installed plugin checks this ${stored.type} answer, or reads its question; job skipped, stored as unavailable`);
				await store({ status: "failed", reason: "unavailable" });
				return;
			}
		}
		const plugin = registry.plugin(stored.type);
		if (plugin?.checked === undefined) {
			log(`evaluate: a ${stored.type} answer has no installed checker; job skipped`);
			return;
		}
		const { checked } = plugin;
		const content = registry.readContent(stored.type, stored.contentVersion, stored.content);
		const toRequest = (answer: unknown): CheckRequest<unknown> | undefined => {
			const parsedAnswer = registry.parseAnswer(answer);
			if (content.status !== "ok" || parsedAnswer.status !== "ok" || parsedAnswer.value.type !== stored.type) {
				return undefined;
			}
			// The plugin's schemas take an answer's own fields, without its type.
			const { type: _type, ...fields } = parsedAnswer.value;
			return callPlugin(stored.type, "preparing an answer check", () => checked.toCheckRequest(content.value, fields));
		};
		const evaluate = async (): Promise<AnswerEvaluation> => {
			const request = toRequest(stored.answer);
			if (request === undefined) {
				// Stored as could not check, never left checking; its value is never logged.
				log(`evaluate: a stored ${stored.type} question or answer does not parse; stored as rejected`);
				return { status: "failed", reason: "rejected" };
			}
			const latexOf = (answer: unknown) => toRequest(answer)?.response;
			const scope = { sessionId, collectionId: stored.collectionId, questionId, questionVersionId: stored.questionVersionId };
			return (
				(await identicalEvaluation(database, { responseId, sessionId, questionId }, request.response, latexOf)) ??
				(await checkAndGroup(stored.type, request, scope, { finalAttempt, budgetSpent }))
			);
		};
		let evaluation: AnswerEvaluation;
		try {
			evaluation = await evaluate();
		} catch (error) {
			if (!(error instanceof PluginFailedError && finalAttempt)) {
				throw error;
			}
			// Never left checking. Not a verdict on the answer, so the same answer sent again is checked again.
			log(`evaluate: ${error.message}; stored as unavailable`);
			evaluation = { status: "failed", reason: "unavailable" };
		}
		await store(evaluation);
	};

	/** Checks the answer through the facade, then groups it; a failed check is stored without a group. */
	async function checkAndGroup(
		type: CheckedQuestionType,
		request: CheckRequest<unknown>,
		scope: GroupScope,
		{ finalAttempt, budgetSpent }: EvaluateAttempt & { budgetSpent: () => boolean },
	): Promise<AnswerEvaluation> {
		let result: CheckResult;
		try {
			result = await facade.check(type, request);
		} catch (error) {
			return failure(error, finalAttempt);
		}
		let groupId: string | null;
		try {
			groupId = await groupAnswer({ database, facade, maxAnswerGroups, budgetSpent }, scope, type, request, result.correct);
		} catch (error) {
			groupId = ungrouped(error, finalAttempt);
		}
		return evaluated(result, groupId);
	}
}

/** A check that gave a verdict, in the group it joined, or null for "Other". */
function evaluated({ correct, canonical }: CheckResult, groupId: string | null): AnswerEvaluation {
	return { status: "evaluated", correct, groupId, canonical: canonical ?? null };
}

/**
 * The group of an answer whose grouping failed with `error`: null, so the
 * check is kept and the answer counts as "Other", or the error again when
 * the job should fail for BullMQ to retry it: an unavailable checker before
 * the last attempt, or anything that is not a checker's failure.
 */
function ungrouped(error: unknown, finalAttempt: boolean): null {
	if (error instanceof CheckerTimeoutError || error instanceof CheckerRejectedError) {
		return null;
	}
	if (error instanceof CheckerUnavailableError && finalAttempt) {
		return null;
	}
	throw error;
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
