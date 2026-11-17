import { createHash, randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createRequestRedisConnection } from "../../../src/services/redis";
import {
	createRedisSessionStore,
	isWellFormedSessionId,
	newSessionId,
	remainingLifetimeMs,
	sessionKey,
} from "../../../src/services/sessions";
import { redisAnswers, resolveTestRedisUrl, servicesRequired } from "../../support/services";

const redisUrl = resolveTestRedisUrl();
const reachable = await redisAnswers(redisUrl);

const HOUR = 3600;
const DAY = 24 * HOUR;

describe("session ids", () => {
	it("are 256 random bits, base64url encoded", () => {
		const ids = new Set(Array.from({ length: 100 }, newSessionId));

		expect(ids.size).toBe(100);
		for (const id of ids) {
			expect(id).toMatch(/^[A-Za-z0-9_-]{43}$/);
			expect(Buffer.from(id, "base64url")).toHaveLength(32);
			expect(isWellFormedSessionId(id)).toBe(true);
		}
	});

	it("are refused when malformed", () => {
		for (const value of ["", "abc", "A".repeat(44), `${"A".repeat(42)}=`, `${"A".repeat(42)}/`]) {
			expect(isWellFormedSessionId(value), value).toBe(false);
		}
	});

	it("are stored under their SHA-256, never in clear", () => {
		const id = newSessionId();
		const key = sessionKey("engageed:", id);

		expect(key).toBe(`engageed:session:${createHash("sha256").update(id).digest("hex")}`);
		expect(key).not.toContain(id);
	});
});

describe("remainingLifetimeMs", () => {
	const lifetime = { ttlSeconds: 7 * DAY, maxAgeSeconds: 30 * DAY };

	it("is the idle TTL while the absolute cap is further away", () => {
		expect(remainingLifetimeMs(0, 0, lifetime)).toBe(7 * DAY * 1000);
		expect(remainingLifetimeMs(0, 20 * DAY * 1000, lifetime)).toBe(7 * DAY * 1000);
	});

	it("is cut short by the absolute cap", () => {
		expect(remainingLifetimeMs(0, 25 * DAY * 1000, lifetime)).toBe(5 * DAY * 1000);
	});

	it("is zero or less once the cap has passed", () => {
		expect(remainingLifetimeMs(0, 30 * DAY * 1000, lifetime)).toBe(0);
		expect(remainingLifetimeMs(0, 31 * DAY * 1000, lifetime)).toBeLessThan(0);
	});

	it("never exceeds the cap when the cap is shorter than the TTL", () => {
		expect(remainingLifetimeMs(0, 0, { ttlSeconds: 7 * DAY, maxAgeSeconds: HOUR })).toBe(HOUR * 1000);
	});
});

describe.runIf(servicesRequired && !reachable)("session store (Valkey required)", () => {
	it("can reach the test Valkey", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but no Valkey answered at the configured URL");
	});
});

describe.skipIf(!reachable)("createRedisSessionStore against a live Valkey", () => {
	const redis = createRequestRedisConnection(redisUrl, "test");
	const keyPrefix = `engageed:test:${randomBytes(4).toString("hex")}:`;
	const sessions = createRedisSessionStore(redis, { ttlSeconds: 60, keyPrefix });

	afterAll(async () => {
		const keys = await redis.keys(`${keyPrefix}*`);
		if (keys.length > 0) {
			await redis.del(...keys);
		}
		await redis.quit();
	});

	it("creates, reads and destroys a session", async () => {
		const { id, expiresInSeconds } = await sessions.create({ userId: "u1" });

		expect(expiresInSeconds).toBe(60);
		expect(await sessions.touch(id)).toEqual({ userId: "u1", expiresInSeconds: expect.any(Number) });
		await sessions.destroy(id);
		expect(await sessions.touch(id)).toBeUndefined();
	});

	it("keeps only a hash of the id in Valkey, with the TTL set", async () => {
		const { id } = await sessions.create({ userId: "u2" });

		const keys = await redis.keys(`${keyPrefix}*`);
		expect(keys).toContain(sessionKey(keyPrefix, id));
		for (const key of keys) {
			expect(key).not.toContain(id);
			expect(await redis.get(key)).not.toContain(id);
		}
		const ttl = await redis.ttl(sessionKey(keyPrefix, id));
		expect(ttl).toBeGreaterThan(55);
		expect(ttl).toBeLessThanOrEqual(60);
	});

	it("restarts the TTL on every touch (sliding expiry)", async () => {
		const { id } = await sessions.create({ userId: "u3" });
		await redis.expire(sessionKey(keyPrefix, id), 5);

		await sessions.touch(id);

		expect(await redis.ttl(sessionKey(keyPrefix, id))).toBeGreaterThan(55);
	});

	it("expires a session that is not touched", async () => {
		const short = createRedisSessionStore(redis, { ttlSeconds: 1, keyPrefix });
		const { id } = await short.create({ userId: "u4" });

		await new Promise((resolve) => setTimeout(resolve, 1200));

		expect(await short.touch(id)).toBeUndefined();
	});

	it("treats a corrupt entry, or one without a creation time, as no session", async () => {
		for (const value of ["not json", JSON.stringify({ userId: "u" })]) {
			const id = newSessionId();
			await redis.set(sessionKey(keyPrefix, id), value, "EX", 60);

			expect(await sessions.touch(id), value).toBeUndefined();
		}
	});

	describe("absolute lifetime, on a fake clock", () => {
		let now = Date.parse("2026-11-01T09:00:00Z");
		const clocked = createRedisSessionStore(redis, {
			ttlSeconds: 7 * DAY,
			maxAgeSeconds: 30 * DAY,
			keyPrefix,
			now: () => now,
		});

		it("keeps sliding a session in daily use, but never past the cap", async () => {
			const created = now;
			const { id, expiresInSeconds } = await clocked.create({ userId: "busy" });
			expect(expiresInSeconds).toBe(7 * DAY);

			now = created + 20 * DAY * 1000;
			expect((await clocked.touch(id))?.expiresInSeconds).toBe(7 * DAY);

			now = created + 26 * DAY * 1000;
			const late = await clocked.touch(id);
			expect(late?.expiresInSeconds).toBe(4 * DAY);
			// The key's own TTL is cut to the cap too.
			const pttl = await redis.pttl(sessionKey(keyPrefix, id));
			expect(pttl).toBeGreaterThan(4 * DAY * 1000 - 5000);
			expect(pttl).toBeLessThanOrEqual(4 * DAY * 1000);
		});

		it("deletes the session and treats it as signed out once the cap has passed", async () => {
			const created = now;
			const { id } = await clocked.create({ userId: "old" });

			now = created + 30 * DAY * 1000 + 1;

			expect(await clocked.touch(id)).toBeUndefined();
			expect(await redis.exists(sessionKey(keyPrefix, id))).toBe(0);
		});

		it("reads a session stored before the cap existed, with an ISO creation time", async () => {
			const id = newSessionId();
			const createdAt = new Date(now - 31 * DAY * 1000).toISOString();
			await redis.set(sessionKey(keyPrefix, id), JSON.stringify({ userId: "legacy", createdAt }), "EX", 60);

			expect(await clocked.touch(id)).toBeUndefined();
		});
	});
});
