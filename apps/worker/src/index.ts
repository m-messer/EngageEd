import { Redis } from "ioredis";
import { Pool } from "pg";
import { createCheckerFacade } from "@engageed/checkers";
import { loadConfig } from "./config";
import { startWorker } from "./worker";

const config = loadConfig();

/** Logs each distinct failure of a connection once: ioredis emits on every failed reconnect. */
function logErrors(redis: Redis, name: string): Redis {
	let lastError = "";
	redis.on("error", (error: Error) => {
		if (error.message !== lastError) {
			lastError = error.message;
			console.error(`${name}: connection error:`, error.message);
		}
	});
	redis.on("ready", () => {
		lastError = "";
	});
	return redis;
}

// BullMQ needs maxRetriesPerRequest to be null on a worker's connection.
const connection = logErrors(new Redis(config.redisUrl, { maxRetriesPerRequest: null }), "redis");
// The results counters and the redis-emitter (ADR-009).
const resultsRedis = logErrors(new Redis(config.redisUrl), "redis (results)");
const pool = new Pool({ connectionString: config.databaseUrl, max: config.databasePoolMax });
// An idle client's error would otherwise crash the process; the message names no query or value.
pool.on("error", (error) => console.error("postgres: idle client error:", error.message));

const worker = startWorker({
	connection,
	results: {
		pool,
		redis: resultsRedis,
		concurrency: config.resultsConcurrency,
		retention: { completedJobs: config.resultsKeepCompletedJobs, failedSeconds: config.resultsKeepFailedSeconds },
	},
	// Answer checks (ADR-013). No adapter is registered yet, so a check fails
	// as unavailable and, after the retries, is stored as "could not check".
	evaluate: {
		concurrency: config.evaluateConcurrency,
		facade: createCheckerFacade({ checkers: {}, timeoutMs: config.checkerTimeoutMs, log: console.log }),
		jobBudgetMs: config.evaluateJobBudgetMs,
		retention: { completedJobs: config.resultsKeepCompletedJobs, failedSeconds: config.resultsKeepFailedSeconds },
	},
});

function shutdown(signal: NodeJS.Signals): void {
	console.log(`${signal} received`);
	worker.stop().then(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
