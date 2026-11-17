import { createServer } from "node:http";
import type { Redis } from "ioredis";
import { describe, expect, it } from "vitest";
import { createRealtime } from "../../src/realtime";
import { createRedisConnection } from "../../src/services/redis";
import { TEST_COOKIE, unusedAuth } from "../support/auth";
import { closedPort, redisAnswers, resolveTestRedisUrl, servicesRequired } from "../support/services";

// Rule 22: close() ends both of the Redis adapter's Valkey connections. The
// connections are opened through `openValkey`, so the test can see them.
const redisUrl = resolveTestRedisUrl();
const reachable = await redisAnswers(redisUrl);

async function openedAndClosed(url: string) {
	const opened: Redis[] = [];
	const realtime = createRealtime({
		auth: unusedAuth,
		cookie: TEST_COOKIE,
		sessions: {} as never,
		redisUrl: url,
		log: () => undefined,
		openValkey: (target, options) => {
			const client = createRedisConnection(target, options);
			client.on("error", () => undefined);
			opened.push(client);
			return client;
		},
	});
	const server = createServer();
	realtime.attach(server);
	try {
		const before = opened.map((client) => client.options.connectionName);
		await realtime.close();
		return { opened, before };
	} finally {
		server.close();
	}
}

describe.skipIf(!reachable && !servicesRequired)("createRealtime's Valkey connections against a live Valkey", () => {
	it("are named, publisher and subscriber, and both have ended after close()", async () => {
		const { opened, before } = await openedAndClosed(redisUrl);

		expect(before).toEqual(["engageed:socket.io-pub", "engageed:socket.io-sub"]);
		expect(opened.map((client) => client.status)).toEqual(["end", "end"]);
	});
});

describe("createRealtime's Valkey connections when Valkey is unreachable", () => {
	it("never try to reconnect after close()", async () => {
		const { opened } = await openedAndClosed(`redis://127.0.0.1:${await closedPort()}`);
		const attempts: string[] = [];
		for (const client of opened) {
			client.on("connecting", () => attempts.push("connecting"));
			client.on("reconnecting", () => attempts.push("reconnecting"));
		}

		// Longer than the longest reconnect delay (two seconds).
		await new Promise((resolve) => setTimeout(resolve, 2200));
		expect(attempts).toEqual([]);
	});
});
