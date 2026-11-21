import { Worker as BullWorker } from "bullmq";
import { Emitter } from "@socket.io/redis-emitter";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { RESULTS_QUEUE_NAME } from "@engageed/shared";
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
	// The messages name no answer. Without an 'error' listener an error would crash the process.
	consumer.on("error", (error) => log(`results: consumer error: ${error.message}`));
	consumer.on("failed", (_job, error) => log(`results: job failed: ${error.message}`));
	return consumer;
};

export type WorkerDependencies = {
	/** BullMQ's connection (maxRetriesPerRequest: null); a real ioredis client when `results` is given. */
	connection: WorkerConnection;
	log?: (message: string) => void;
	/** Starts the results consumer when given. */
	results?: WorkerResults;
	/** How the results consumer is created; tests replace it. */
	createConsumer?: ResultsConsumerFactory;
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
 * redis-emitter to every API replica's instructor room.
 */
export function startWorker({ connection, log = console.log, results, createConsumer = createBullConsumer }: WorkerDependencies): Worker {
	let stopping: Promise<void> | undefined;
	let isReady = false;

	let consumer: ResultsConsumer | undefined;
	if (results) {
		const emitter = new Emitter(results.redis);
		consumer = createConsumer({
			connection: connection as Redis,
			concurrency: results.concurrency,
			retention: results.retention ?? DEFAULT_RESULTS_RETENTION,
			process: createResultsProcessor({
				db: createResultsDatabase(results.pool),
				counters: createResultsCounters(results.redis),
				emit: (room, event, payload) => emitter.to(room).emit(event, payload),
				log,
			}),
			log,
		});
	}

	const ready = Promise.all([connection.ping(), consumer?.waitUntilReady()]).then(() => {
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
				await consumer?.close(!isReady).catch(() => undefined);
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
