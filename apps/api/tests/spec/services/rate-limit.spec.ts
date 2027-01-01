import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { createRedisRateLimiter } from "../../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { closedPort, redisAnswers, resolveTestRedisUrl, servicesRequired } from "../../support/services";

const redisUrl = resolveTestRedisUrl();
const reachable = await redisAnswers(redisUrl);

describe("createRedisRateLimiter when Valkey is down", () => {
	it("fails closed, quickly", async () => {
		const redis = createRequestRedisConnection(`redis://127.0.0.1:${await closedPort()}`, "test");
		redis.on("error", () => undefined);
		try {
			const limiter = createRedisRateLimiter(redis);
			const started = Date.now();

			await expect(limiter.attempt([{ key: "k", limit: 5 }], 1000)).rejects.toBeInstanceOf(
				DependencyUnavailableError,
			);
			expect(Date.now() - started).toBeLessThan(2000);
		} finally {
			redis.disconnect();
		}
	});
});

describe.runIf(servicesRequired && !reachable)("rate limiter (Valkey required)", () => {
	it("can reach the test Valkey", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but no Valkey answered at the configured URL");
	});
});

describe.skipIf(!reachable)("createRedisRateLimiter against a live Valkey", () => {
	const prefix = `engageed:test:${randomBytes(4).toString("hex")}:`;
	// Two connections, as two API replicas would have.
	const first = createRequestRedisConnection(redisUrl, "test-1");
	const second = createRequestRedisConnection(redisUrl, "test-2");
	const a = createRedisRateLimiter(first);
	const b = createRedisRateLimiter(second);
	let n = 0;
	const key = () => `${prefix}${n++}`;

	afterAll(async () => {
		const keys = await first.keys(`${prefix}*`);
		if (keys.length > 0) {
			await first.del(...keys);
		}
		await Promise.all([first.quit(), second.quit()]);
	});

	it("allows up to the limit, then refuses with the time left in the window", async () => {
		const counter = key();
		for (let i = 0; i < 3; i++) {
			expect(await a.attempt([{ key: counter, limit: 3 }], 10_000)).toEqual({ allowed: true });
		}

		const refused = await a.attempt([{ key: counter, limit: 3 }], 10_000);

		expect(refused).toEqual({ allowed: false, retryAfterMs: expect.any(Number) });
		expect(refused.allowed || refused.retryAfterMs).toBeGreaterThan(9000);
		expect(refused.allowed || refused.retryAfterMs).toBeLessThanOrEqual(10_000);
		// A refused attempt is not counted.
		expect(await first.get(counter)).toBe("3");
	});

	it("shares counts between clients, as between replicas", async () => {
		const counter = key();
		await a.attempt([{ key: counter, limit: 2 }], 10_000);
		await b.attempt([{ key: counter, limit: 2 }], 10_000);

		expect((await a.attempt([{ key: counter, limit: 2 }], 10_000)).allowed).toBe(false);
		expect((await b.attempt([{ key: counter, limit: 2 }], 10_000)).allowed).toBe(false);
	});

	it("counts nothing when any rule is over its limit", async () => {
		const tight = key();
		const loose = key();
		await a.attempt([{ key: tight, limit: 1 }], 10_000);

		const decision = await a.attempt(
			[
				{ key: tight, limit: 1 },
				{ key: loose, limit: 100 },
			],
			10_000,
		);

		expect(decision.allowed).toBe(false);
		expect(await first.get(loose)).toBeNull();
	});

	it("never lets concurrent attempts past the limit", async () => {
		const counter = key();

		const decisions = await Promise.all(
			Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b).attempt([{ key: counter, limit: 5 }], 10_000)),
		);

		expect(decisions.filter((decision) => decision.allowed)).toHaveLength(5);
	});

	it("starts a new window when the old one ends", async () => {
		const counter = key();
		await a.attempt([{ key: counter, limit: 1 }], 200);
		expect((await a.attempt([{ key: counter, limit: 1 }], 200)).allowed).toBe(false);

		await new Promise((resolve) => setTimeout(resolve, 300));

		expect((await a.attempt([{ key: counter, limit: 1 }], 200)).allowed).toBe(true);
	});

	// F18: a session's Q&A limit can change while students ask, and the new
	// limit holds from the next question, so each attempt is judged by the
	// limit it is given, against the count the window already holds.
	it("judges each attempt by the limit it is given, so a raised or lowered limit holds from the next attempt", async () => {
		const raised = key();
		await a.attempt([{ key: raised, limit: 2 }], 10_000);
		await a.attempt([{ key: raised, limit: 2 }], 10_000);
		expect((await a.attempt([{ key: raised, limit: 2 }], 10_000)).allowed).toBe(false);
		expect(await b.attempt([{ key: raised, limit: 4 }], 10_000)).toEqual({ allowed: true });
		expect(await b.attempt([{ key: raised, limit: 4 }], 10_000)).toEqual({ allowed: true });
		expect((await a.attempt([{ key: raised, limit: 4 }], 10_000)).allowed).toBe(false);
		expect(await first.get(raised)).toBe("4");

		const lowered = key();
		await a.attempt([{ key: lowered, limit: 5 }], 10_000);
		await a.attempt([{ key: lowered, limit: 5 }], 10_000);
		const refused = await b.attempt([{ key: lowered, limit: 1 }], 10_000);
		expect(refused).toEqual({ allowed: false, retryAfterMs: expect.any(Number) });
		expect(await first.get(lowered)).toBe("2");
	});

	it("forgives: deletes reset counters and decrements refunded ones", async () => {
		const reset = key();
		const refund = key();
		const empty = key();
		await a.attempt([{ key: reset, limit: 10 }], 10_000);
		await a.attempt([{ key: reset, limit: 10 }], 10_000);
		await a.attempt([{ key: refund, limit: 10 }], 10_000);
		await a.attempt([{ key: refund, limit: 10 }], 10_000);

		await a.forgive([reset], [refund, empty]);

		expect(await first.get(reset)).toBeNull();
		expect(await first.get(refund)).toBe("1");
		expect(await first.pttl(refund)).toBeGreaterThan(0);
		// Refunding a counter that does not exist leaves nothing behind.
		expect(await first.get(empty)).toBeNull();
	});
});
