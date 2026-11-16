import { Redis } from "ioredis";

export type RedisService = ReturnType<typeof createRedis>;

/** Connects in the background and keeps reconnecting; call `close` on shutdown. */
export function createRedis(redisUrl: string) {
	const client = new Redis(redisUrl, {
		connectTimeout: 2000,
		// Fail commands straight away while disconnected instead of queueing
		// them until the server returns, so a health check gets an answer.
		enableOfflineQueue: false,
		maxRetriesPerRequest: 1,
		retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
	});
	let lastError = "";
	client.on("error", (error: Error) => {
		// ioredis emits on every failed reconnect; log each distinct failure once.
		if (error.message !== lastError) {
			lastError = error.message;
			console.error("redis: connection error:", error.message);
		}
	});
	client.on("ready", () => {
		lastError = "";
	});

	return {
		client,
		async ping(): Promise<void> {
			await client.ping();
		},
		async close(): Promise<void> {
			client.disconnect();
		},
	};
}
