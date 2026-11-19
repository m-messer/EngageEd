import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import express from "express";
import type { Redis } from "ioredis";
import { describe, expect, it } from "vitest";
import { createRealtime } from "../../src/realtime";
import { createRedisConnection } from "../../src/services/redis";
import { TEST_COOKIE, unusedAuth } from "../support/auth";
import { listen, quietPeriod, watcher } from "../support/live-sessions";
import { closedPort, redisAnswers, resolveTestRedisUrl, servicesRequired } from "../support/services";

// Socket.IO's use of Valkey through the Redis adapter. Rule 22: close() ends
// both of the adapter's connections, which are opened through `openValkey`
// so the test can see them. And signing out on one replica disconnects that
// sign-in session's sockets on another.
const redisUrl = resolveTestRedisUrl();
const reachable = await redisAnswers(redisUrl);

describe.skipIf(!reachable && !servicesRequired)("signing out across replicas sharing a live Valkey", () => {
	it("disconnects the sign-in session's sockets on the other replica, and no one else's", async () => {
		const auth = {
			...unusedAuth,
			authenticate: async () => ({ user: { id: randomUUID(), email: "ada@example.org", displayName: "Ada" }, expiresInSeconds: 600 }),
		};
		const replica = () =>
			listen(express(), createRealtime({ auth, cookie: TEST_COOKIE, sessions: {} as never, redisUrl, log: () => undefined }));
		const [left, right] = [await replica(), await replica()];
		const authSessionId = randomUUID().replaceAll("-", "");
		const [mine, theirs] = [
			await watcher(left.url, { cookie: `engageed_session=${authSessionId}` }),
			await watcher(left.url, { cookie: `engageed_session=${randomUUID().replaceAll("-", "")}` }),
		];
		const reasons: Record<string, string> = {};
		mine.socket.on("disconnect", (reason) => (reasons.mine = reason));
		theirs.socket.on("disconnect", (reason) => (reasons.theirs = reason));
		try {
			// Let both adapters finish subscribing.
			await quietPeriod(300);
			(right.realtime as ReturnType<typeof createRealtime>).sessionEnded(authSessionId);
			await quietPeriod(500);

			expect(reasons).toEqual({ mine: "io server disconnect" });
		} finally {
			mine.close();
			theirs.close();
			await Promise.all([left.close(), right.close()]);
		}
	});
});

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
