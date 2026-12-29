import { setTimeout as delay } from "node:timers/promises";
import { drizzle } from "drizzle-orm/node-postgres";
import { Redis } from "ioredis";
import { schema } from "@engageed/db";
import { createInstalledPluginSource, createPluginHost, watchInstalledPlugins } from "@engageed/plugin-host";
import { PLUGINS } from "@engageed/plugins";
import { createWorkerCheckerFacade } from "./checkers";
import { loadConfig } from "./config";
import { buildWorkerQuestionTypes } from "./plugins";
import { createWorkerPool } from "./postgres";
import { startWorker, type Worker } from "./worker";

const config = loadConfig();
// Before any connection opens: a malformed bundled plugin, or a checker whose
// variables its plugin refuses, stops the process here, naming the plugin
// (ADR-015). Only a check: what the jobs use comes from the host below.
buildWorkerQuestionTypes(PLUGINS, config, console.log);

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

const pool = createWorkerPool(config);
// The bundled plugins and those installed while this runs (ADR-016). The
// registry and the facade ask for the current ones each time, so the
// processors keep the objects they are given here.
const pluginHost = createPluginHost({
	bundled: PLUGINS,
	source: createInstalledPluginSource(drizzle(pool, { schema })),
	trustedKeys: config.pluginTrustedKeys,
	checkerHosts: config.pluginCheckerHosts,
	buildParts: (candidate, storedSettings) => ({ checkers: createWorkerCheckerFacade(config, console.log, candidate, storedSettings) }),
	log: console.error,
});
// Its own connection, since a subscribed one takes no other commands. It
// waits out an outage of Valkey, however long, and subscribes again.
const pluginsRedis = logErrors(
	new Redis(config.redisUrl, { connectionName: "engageed:plugins", maxRetriesPerRequest: null }),
	"redis (plugins)",
);
// Settles once the installed plugins are loaded or cannot be: Postgres and
// each plugin have a time limit, so one that does not answer only delays it.
const watching = watchInstalledPlugins(pluginHost, pluginsRedis);

function startConsumers(): Worker {
	return startWorker({
		// BullMQ needs maxRetriesPerRequest to be null on a worker's connection.
		connection: logErrors(new Redis(config.redisUrl, { maxRetriesPerRequest: null }), "redis"),
		registry: pluginHost.registry,
		pluginHost,
		results: {
			pool,
			// The results counters and the redis-emitter (ADR-009).
			redis: logErrors(new Redis(config.redisUrl), "redis (results)"),
			concurrency: config.resultsConcurrency,
			retention: { completedJobs: config.resultsKeepCompletedJobs, failedSeconds: config.resultsKeepFailedSeconds },
		},
		// Answer checks (ADR-013). A check whose checker is unavailable is stored,
		// after the retries, as "could not check".
		evaluate: {
			concurrency: config.evaluateConcurrency,
			facade: pluginHost.facade((parts) => parts.checkers),
			jobBudgetMs: config.evaluateJobBudgetMs,
			retention: { completedJobs: config.resultsKeepCompletedJobs, failedSeconds: config.resultsKeepFailedSeconds },
		},
	});
}

/** Stops watching, then closes the connection. During boot it waits for the first refresh. */
async function closePluginWatch(): Promise<void> {
	(await watching).stop();
	if (pluginsRedis.status === "ready") {
		await pluginsRedis.quit().catch(() => pluginsRedis.disconnect());
	} else {
		pluginsRedis.disconnect();
	}
}

/** How long a stop during boot waits for the plugins still being read, which nothing depends on, before it exits anyway. */
const BOOT_STOP_TIMEOUT_MS = 1500;

let worker: Worker | undefined;
let isStopping = false;

function shutdown(signal: NodeJS.Signals): void {
	console.log(`${signal} received`);
	if (isStopping) {
		return;
	}
	isStopping = true;
	const stopped =
		worker === undefined
			? Promise.race([closePluginWatch().then(() => pool.end()), delay(BOOT_STOP_TIMEOUT_MS)])
			: Promise.all([closePluginWatch(), worker.stop()]);
	void stopped.finally(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

// After the signals are handled, so one that arrives while the plugins load
// still stops the worker cleanly, and it never takes a job afterwards.
void watching.then(() => {
	if (!isStopping) {
		worker = startConsumers();
	}
});
