import { afterAll, describe, expect, it } from "vitest";
import { createRedisConnection, createRedisProbe } from "../../../src/services/redis";
import {
	closedPort,
	redisAnswers,
	resolveTestRedisUrl,
	servicesRequired,
	silentServer,
} from "../../support/services";

const redisUrl = resolveTestRedisUrl();
const reachable = await redisAnswers(redisUrl);

describe("createRedisProbe().ping when Valkey is down", () => {
	it("rejects quickly when nothing listens on the port", async () => {
		const probe = createRedisProbe(`redis://127.0.0.1:${await closedPort()}`);
		try {
			const started = Date.now();
			await expect(probe.ping()).rejects.toThrow();
			expect(Date.now() - started).toBeLessThan(1500);
		} finally {
			await probe.close();
		}
	});

	it("rejects within its timeout when the server accepts and never answers", async () => {
		const silent = await silentServer();
		const probe = createRedisProbe(`redis://127.0.0.1:${silent.port}`, { timeoutMs: 200 });
		try {
			const started = Date.now();
			const pings = await Promise.allSettled([probe.ping(), probe.ping(), probe.ping()]);
			expect(pings.map((ping) => ping.status)).toEqual(["rejected", "rejected", "rejected"]);
			expect(Date.now() - started).toBeLessThan(1500);
		} finally {
			await probe.close();
			await silent.close();
		}
	});
});

describe("createRedisProbe().ping on a fresh probe", () => {
	it("waits for the first connection instead of failing at once", async () => {
		const silent = await silentServer();
		const probe = createRedisProbe(`redis://127.0.0.1:${silent.port}`, { timeoutMs: 300 });
		try {
			const started = Date.now();
			await expect(probe.ping()).rejects.toThrow();
			// It waited for the connection (and then the answer) rather than failing at once.
			expect(Date.now() - started).toBeGreaterThanOrEqual(250);
		} finally {
			await probe.close();
			await silent.close();
		}
	});
});

describe("createRedisConnection", () => {
	it("queues commands while disconnected instead of failing them", async () => {
		const connection = createRedisConnection(`redis://127.0.0.1:${await closedPort()}`, {
			name: "test",
			lazyConnect: true,
		});
		try {
			expect(connection.options.enableOfflineQueue).toBe(true);
			expect(connection.options.maxRetriesPerRequest).not.toBe(1);
		} finally {
			connection.disconnect();
		}
	});

	it("lets the caller override the defaults, as BullMQ needs", async () => {
		const connection = createRedisConnection("redis://127.0.0.1:6379", {
			lazyConnect: true,
			maxRetriesPerRequest: null,
		});
		try {
			expect(connection.options.maxRetriesPerRequest).toBeNull();
		} finally {
			connection.disconnect();
		}
	});
});

describe.runIf(servicesRequired && !reachable)("Redis probe (Valkey required)", () => {
	it("can reach the test Valkey", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but no Valkey answered at the configured URL");
	});
});

describe.skipIf(!reachable)("against a live Valkey", () => {
	const probe = createRedisProbe(redisUrl);
	const connection = createRedisConnection(redisUrl, { name: "test" });

	afterAll(async () => {
		await probe.close();
		await connection.quit();
	});

	it("the probe's first ping resolves, without waiting for a connection first", async () => {
		const fresh = createRedisProbe(redisUrl);
		try {
			await expect(fresh.ping()).resolves.toBeUndefined();
		} finally {
			await fresh.close();
		}
	});

	it("the probe's ping resolves", async () => {
		await expect(probe.ping()).resolves.toBeUndefined();
	});

	it("a general-purpose connection runs commands", async () => {
		const key = `engageed:test:${Date.now()}`;
		await connection.set(key, "1", "EX", 10);
		expect(await connection.get(key)).toBe("1");
		await connection.del(key);
	});
});
