import { Worker as BullWorker, Queue } from "bullmq";
import { Emitter } from "@socket.io/redis-emitter";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import type { CheckerFacade } from "@engageed/checkers";
import { schema } from "@engageed/db";
import type { PluginHost } from "@engageed/plugin-host";
import { EVALUATE_QUEUE_NAME, RESULTS_QUEUE_NAME } from "@engageed/shared";
import { createEvaluateProcessor, createResultsNotifier, type EvaluateAttempt, type ResultsJobQueue } from "./evaluate";
import { failingSafely } from "./job-failures";
import type { ServerRegistry } from "./registry";
import { createResultsCounters, createResultsDatabase, createResultsProcessor } from "./results";

/** The part of an ioredis client the worker uses, so tests can pass a fake. */
export type WorkerConnection = {
	ping(): Promise<unknown>;
	quit(): Promise<unknown>;
	disconnect(): void;
};

/** What the results consumer needs (ADR-009). */
export type WorkerResults = {
	/** For the two reads; ended on stop. */
	pool: Pool;
	/** For the counters and the redis-emitter; a plain connection, quit on stop. */
	redis: Redis;
	/** How many jobs are tallied at once. */
	concurrency: number;
	/** DEFAULT_RESULTS_RETENTION when not given. */
	retention?: ResultsRetention;
};

/** Finished jobs BullMQ keeps, so Valkey stays bounded. */
export type ResultsRetention = {
	/** How many of the latest completed jobs are kept. */
	completedJobs: number;
	/** How long a failed job is kept, in seconds. */
	failedSeconds: number;
};

export const DEFAULT_RESULTS_RETENTION: ResultsRetention = { completedJobs: 1000, failedSeconds: 24 * 60 * 60 };

/** The part of a BullMQ Worker the worker uses. */
export type ResultsConsumer = {
	waitUntilReady(): Promise<unknown>;
	close(force?: boolean): Promise<void>;
};

export type ResultsConsumerFactory = (options: {
	connection: Redis;
	concurrency: number;
	retention: ResultsRetention;
	process: (data: unknown) => Promise<void>;
	log: (message: string) => void;
}) => ResultsConsumer;

/** A BullMQ Worker on RESULTS_QUEUE_NAME; it does not close `connection`, which was given to it. */
const createBullConsumer: ResultsConsumerFactory = ({ connection, concurrency, retention, process, log }) => {
	const consumer = new BullWorker(RESULTS_QUEUE_NAME, (job) => process(job.data), {
		connection,
		concurrency,
		removeOnComplete: { count: retention.completedJobs },
		removeOnFail: { age: retention.failedSeconds },
	});
	// The messages name no answer (failingSafely). Without an 'error' listener an error would crash the process.
	consumer.on("error", (error) => log(`results: consumer error: ${error.message}`));
	consumer.on("failed", (_job, error) => log(`results: job failed: ${error.message}`));
	return consumer;
};

/** What the evaluate consumer needs (ADR-013), beside the results consumer's pool and connection. */
export type WorkerEvaluate = {
	/** How many answers are checked at once. */
	concurrency: number;
	/** The checker facade (ADR-012), with the checker time limit. */
	facade: CheckerFacade;
	/** DEFAULT_RESULTS_RETENTION when not given. */
	retention?: ResultsRetention;
	/** The time one job may spend on its checker calls, in milliseconds; the processor's default when not given. */
	jobBudgetMs?: number;
};

/** The part of a BullMQ Job the evaluate consumer reads to tell its last attempt. */
export type AttemptedJob = { attemptsMade: number; opts: { attempts?: number } };

/** Whether this run of the job is its last: BullMQ counts `attemptsMade` before the run. */
export function isFinalAttempt({ attemptsMade, opts }: AttemptedJob): boolean {
	return attemptsMade + 1 >= (opts.attempts ?? 1);
}

export type EvaluateConsumerFactory = (options: {
	connection: Redis;
	concurrency: number;
	retention: ResultsRetention;
	process: (data: unknown, attempt: EvaluateAttempt) => Promise<void>;
	log: (message: string) => void;
}) => ResultsConsumer;

/** A BullMQ Worker on EVALUATE_QUEUE_NAME; it does not close `connection`, which was given to it. */
const createBullEvaluateConsumer: EvaluateConsumerFactory = ({ connection, concurrency, retention, process, log }) => {
	const consumer = new BullWorker(EVALUATE_QUEUE_NAME, (job) => process(job.data, { finalAttempt: isFinalAttempt(job) }), {
		connection,
		concurrency,
		removeOnComplete: { count: retention.completedJobs },
		removeOnFail: { age: retention.failedSeconds },
	});
	// The messages name no answer (failingSafely).
	consumer.on("error", (error) => log(`evaluate: consumer error: ${error.message}`));
	consumer.on("failed", (_job, error) => log(`evaluate: job failed: ${error.message}`));
	return consumer;
};

/** The queue the tally after a check is added to. */
export type TallyQueue = ResultsJobQueue & { close(): Promise<void> };

export type TallyQueueFactory = (redis: Redis) => TallyQueue;

/** A BullMQ Queue on RESULTS_QUEUE_NAME; it does not close `redis`, which was given to it. */
const createBullTallyQueue: TallyQueueFactory = (redis) => new Queue(RESULTS_QUEUE_NAME, { connection: redis });

export type WorkerDependencies = {
	/** BullMQ's connection (maxRetriesPerRequest: null); a real ioredis client when `results` is given. */
	connection: WorkerConnection;
	log?: (message: string) => void;
	/** Starts the results consumer when given. */
	results?: WorkerResults;
	/** How the results consumer is created; tests replace it. */
	createConsumer?: ResultsConsumerFactory;
	/** Starts the evaluate consumer when given with `results`, whose pool and connection it shares. */
	evaluate?: WorkerEvaluate;
	/** How the evaluate consumer is created; tests replace it. */
	createEvaluateConsumer?: EvaluateConsumerFactory;
	/** How the queue of tallies after a check is created; tests replace it. */
	createTallyQueue?: TallyQueueFactory;
	/** The installed plugins the processors dispatch through; the registry of the bundled `PLUGINS` when left out. */
	registry?: ServerRegistry;
	/**
	 * Runs each job on the plugins that are newest when it starts, until it
	 * ends, and lets it catch up (ADR-016). Left out, the plugins never change.
	 */
	pluginHost?: Pick<PluginHost<unknown>, "run" | "catchUp">;
};

export type Worker = {
	/** Resolves once Valkey has answered and the consumers are ready. */
	ready: Promise<void>;
	/** Closes the consumers, then the pool and the connections. Safe to call before `ready` and more than once. */
	stop(): Promise<void>;
};

/** quit(), or disconnect() when that fails. */
async function close(connection: { quit(): Promise<unknown>; disconnect(): void }): Promise<void> {
	await connection.quit().catch(() => connection.disconnect());
}

/**
 * Starts the worker process: waits for Valkey and, with `results`, starts the
 * BullMQ consumer that tallies live results and pushes them through the
 * redis-emitter to every API replica's instructor and presenter rooms. With `evaluate` too,
 * it starts the consumer that checks answers and queues a tally after each.
 */
export function startWorker({
	connection,
	log = console.log,
	results,
	createConsumer = createBullConsumer,
	evaluate,
	createEvaluateConsumer = createBullEvaluateConsumer,
	createTallyQueue = createBullTallyQueue,
	registry,
	pluginHost,
}: WorkerDependencies): Worker {
	/** Runs a job on one set of plugins (ADR-016). What it fails with is safe to log and to keep. */
	const runJob = (work: () => Promise<void>): Promise<void> =>
		failingSafely(() => (pluginHost === undefined ? work() : pluginHost.run(work)));
	const catchUp = pluginHost?.catchUp;
	let stopping: Promise<void> | undefined;
	let isReady = false;

	let consumer: ResultsConsumer | undefined;
	if (results) {
		const emitter = new Emitter(results.redis);
		const tally = createResultsProcessor({
			db: createResultsDatabase(results.pool),
			counters: createResultsCounters(results.redis),
			emit: (room, event, payload) => emitter.to(room).emit(event, payload),
			emitToPresenters: (room: string, event: string, payload: unknown) => emitter.to(room).emit(event, payload),
			log,
			registry,
			catchUp,
		});
		consumer = createConsumer({
			connection: connection as Redis,
			concurrency: results.concurrency,
			retention: results.retention ?? DEFAULT_RESULTS_RETENTION,
			process: (data) => runJob(() => tally(data)),
			log,
		});
	}

	let evaluateConsumer: ResultsConsumer | undefined;
	let tallyQueue: TallyQueue | undefined;
	if (results && evaluate) {
		tallyQueue = createTallyQueue(results.redis);
		const checkAnswer = createEvaluateProcessor({
			database: drizzle(results.pool, { schema }),
			facade: evaluate.facade,
			notifyResults: createResultsNotifier(results.redis, tallyQueue),
			log,
			jobBudgetMs: evaluate.jobBudgetMs,
			registry,
			catchUp,
		});
		evaluateConsumer = createEvaluateConsumer({
			connection: connection as Redis,
			concurrency: evaluate.concurrency,
			retention: evaluate.retention ?? DEFAULT_RESULTS_RETENTION,
			process: (data, attempt) => runJob(() => checkAnswer(data, attempt)),
			log,
		});
	}

	const ready = Promise.all([connection.ping(), consumer?.waitUntilReady(), evaluateConsumer?.waitUntilReady()]).then(() => {
		isReady = true;
		log("Worker ready");
	});
	// A stop before Valkey answers rejects the ping; that is not a failure.
	ready.catch(() => undefined);

	return {
		ready,
		stop() {
			stopping ??= (async () => {
				log("Worker shutting down");
				// Lets jobs in flight finish; before `ready` there are none to wait for.
				await Promise.all([
					consumer?.close(!isReady).catch(() => undefined),
					evaluateConsumer?.close(!isReady).catch(() => undefined),
				]);
				// Before its connection, as it runs commands on it while closing. Before
				// `ready` it would wait for Valkey, so it is left to the disconnect.
				const tallyQueueClosed = tallyQueue?.close().catch(() => undefined);
				if (isReady) {
					await tallyQueueClosed;
				}
				await results?.pool.end().catch(() => undefined);
				for (const redis of results ? [results.redis, connection] : [connection]) {
					if (isReady) {
						// Lets commands in flight finish before the socket closes.
						await close(redis);
					} else {
						redis.disconnect();
					}
				}
				log("Worker stopped");
			})();
			return stopping;
		},
	};
}
