import { createHash, randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createRequestRedisConnection } from "../../../src/services/redis";
import {
	createRedisSessionStore,
	isWellFormedSessionId,
	newSessionId,
	sessionKey,
} from "../../../src/services/sessions";
import { redisAnswers, resolveTestRedisUrl, servicesRequired } from "../../support/services";

const redisUrl = resolveTestRedisUrl();
const reachable = await redisAnswers(redisUrl);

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
		const id = await sessions.create({ userId: "u1" });

		expect(await sessions.touch(id)).toEqual({ userId: "u1" });
		await sessions.destroy(id);
		expect(await sessions.touch(id)).toBeUndefined();
	});

	it("keeps only a hash of the id in Valkey, with the TTL set", async () => {
		const id = await sessions.create({ userId: "u2" });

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
		const id = await sessions.create({ userId: "u3" });
		await redis.expire(sessionKey(keyPrefix, id), 5);

		await sessions.touch(id);

		expect(await redis.ttl(sessionKey(keyPrefix, id))).toBeGreaterThan(55);
	});

	it("expires a session that is not touched", async () => {
		const short = createRedisSessionStore(redis, { ttlSeconds: 1, keyPrefix });
		const id = await short.create({ userId: "u4" });

		await new Promise((resolve) => setTimeout(resolve, 1200));

		expect(await short.touch(id)).toBeUndefined();
	});

	it("treats a corrupt entry as no session", async () => {
		const id = newSessionId();
		await redis.set(sessionKey(keyPrefix, id), "not json", "EX", 60);

		expect(await sessions.touch(id)).toBeUndefined();
	});
});
