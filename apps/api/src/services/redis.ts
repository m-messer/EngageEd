import { Redis, type RedisOptions } from "ioredis";

/**
 * Logs connection errors under `name`. ioredis emits on every failed
 * reconnect; this logs each distinct failure once until the client is ready.
 */
function logConnectionErrors(client: Redis, name: string): void {
	let lastError = "";
	client.on("error", (error: Error) => {
		if (error.message !== lastError) {
			lastError = error.message;
			console.error(`redis (${name}): connection error:`, error.message);
		}
	});
	client.on("ready", () => {
		lastError = "";
	});
}

/** Reconnects with a growing delay, capped at two seconds, and never gives up. */
const retryStrategy = (attempt: number) => Math.min(attempt * 200, 2000);

/**
 * Opens a general-purpose connection for the features that use Valkey: the
 * session store, the Socket.IO adapter (one for publishing and one for
 * subscribing) and BullMQ queues. Commands sent while disconnected are queued
 * and retried, so a short Valkey restart is invisible to callers. Pass
 * `options` to override, for example `maxRetriesPerRequest: null` for BullMQ.
 * The caller owns the client and must `quit()` it on shutdown.
 */
export function createRedisConnection(
	redisUrl: string,
	{ name = "connection", ...options }: RedisOptions & { name?: string } = {},
): Redis {
	const client = new Redis(redisUrl, {
		connectTimeout: 10_000,
		retryStrategy,
		...options,
	});
	logConnectionErrors(client, name);
	return client;
}

/**
 * Options for a connection that serves HTTP requests, such as sessions and
 * rate limits. Commands still queue while (re)connecting, so requests right
 * after start-up or during a blip succeed, but each one fails after
 * `commandTimeout` at the latest, and after the first failed reconnect when
 * Valkey refuses connections, so a request answers 503 quickly instead of
 * hanging.
 */
export const REQUEST_REDIS_OPTIONS = {
	connectTimeout: 2000,
	commandTimeout: 1000,
	maxRetriesPerRequest: 1,
} satisfies RedisOptions;

/** A `createRedisConnection` with `REQUEST_REDIS_OPTIONS`. */
export function createRequestRedisConnection(redisUrl: string, name: string): Redis {
	return createRedisConnection(redisUrl, { name, ...REQUEST_REDIS_OPTIONS });
}

export type RedisProbe = ReturnType<typeof createRedisProbe>;

export type RedisProbeOptions = {
	/** How long the probe waits for a connection, and then for each answer. */
	timeoutMs?: number;
};

/**
 * The health check's own connection, tuned to fail fast: while Valkey is
 * unreachable a ping fails at once instead of waiting in the offline queue,
 * and a ping that gets no answer fails after `timeoutMs` instead of waiting
 * for ever. That is wrong for any other use, so the client is not exposed;
 * use `createRedisConnection` instead.
 */
export function createRedisProbe(redisUrl: string, { timeoutMs = 1500 }: RedisProbeOptions = {}) {
	const client = new Redis(redisUrl, {
		connectTimeout: timeoutMs,
		commandTimeout: timeoutMs,
		enableOfflineQueue: false,
		maxRetriesPerRequest: 1,
		retryStrategy,
	});
	logConnectionErrors(client, "health");

	/**
	 * While the first connection (or a reconnect) is under way, waits up to
	 * `timeoutMs` for it, so a ping right after start does not fail just
	 * because the offline queue is off. Any other state fails in `ping` at once.
	 */
	function untilReady(): Promise<void> {
		if (client.status !== "connecting" && client.status !== "connect") {
			return Promise.resolve();
		}
		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(timer);
				client.off("ready", done);
				client.off("error", done);
				resolve();
			};
			const timer = setTimeout(done, timeoutMs);
			client.once("ready", done);
			client.once("error", done);
		});
	}

	return {
		async ping(): Promise<void> {
			await untilReady();
			await client.ping();
		},
		async close(): Promise<void> {
			client.disconnect();
		},
	};
}
