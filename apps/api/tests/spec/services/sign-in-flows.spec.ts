import { createHash, randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { createRequestRedisConnection } from "../../../src/services/redis";
import {
	createRedisSignInFlowStore,
	SIGN_IN_FLOW_TTL_SECONDS,
	signInFlowKey,
	type SignInFlow,
} from "../../../src/services/sign-in-flows";
import { closedPort, redisAnswers, resolveTestRedisUrl, servicesRequired } from "../../support/services";

const redisUrl = resolveTestRedisUrl();
const reachable = await redisAnswers(redisUrl);

const random = () => randomBytes(32).toString("base64url");
const flow = (): SignInFlow => ({ bindingId: random(), nonce: random(), verifier: random(), returnTo: "/EducatorHome" });

describe("signInFlowKey", () => {
	it("stores a state under its SHA-256, never in clear", () => {
		const state = random();
		const key = signInFlowKey("engageed:", state);

		expect(key).toBe(`engageed:signin:${createHash("sha256").update(state).digest("hex")}`);
		expect(key).not.toContain(state);
	});

	it("keeps pending flows for ten minutes", () => {
		expect(SIGN_IN_FLOW_TTL_SECONDS).toBe(600);
	});
});

describe("createRedisSignInFlowStore when Valkey is unreachable", () => {
	it("throws DependencyUnavailableError", async () => {
		const redis = createRequestRedisConnection(`redis://127.0.0.1:${await closedPort()}`, "test");
		redis.on("error", () => undefined);
		const flows = createRedisSignInFlowStore(redis);
		try {
			await expect(flows.save(random(), flow())).rejects.toBeInstanceOf(DependencyUnavailableError);
			await expect(flows.take(random())).rejects.toBeInstanceOf(DependencyUnavailableError);
		} finally {
			redis.disconnect();
		}
	});
});

describe.runIf(servicesRequired && !reachable)("sign-in flow store (Valkey required)", () => {
	it("can reach the test Valkey", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but no Valkey answered at the configured URL");
	});
});

describe.skipIf(!reachable)("createRedisSignInFlowStore against a live Valkey", () => {
	const redis = createRequestRedisConnection(redisUrl, "test");
	const keyPrefix = `engageed:test:${randomBytes(4).toString("hex")}:`;
	const flows = createRedisSignInFlowStore(redis, { keyPrefix });

	afterAll(async () => {
		const keys = await redis.keys(`${keyPrefix}*`);
		if (keys.length > 0) {
			await redis.del(...keys);
		}
		await redis.quit();
	});

	it("saves a flow with a ten-minute TTL and returns it exactly once", async () => {
		const state = random();
		const saved = flow();
		await flows.save(state, saved);

		const ttl = await redis.ttl(signInFlowKey(keyPrefix, state));
		expect(ttl).toBeGreaterThan(590);
		expect(ttl).toBeLessThanOrEqual(600);
		expect(await flows.take(state)).toEqual(saved);
		expect(await flows.take(state)).toBeUndefined();
		expect(await redis.exists(signInFlowKey(keyPrefix, state))).toBe(0);
	});

	it("hands a flow to only one of many concurrent takes", async () => {
		const state = random();
		await flows.save(state, flow());

		const results = await Promise.all(Array.from({ length: 10 }, () => flows.take(state)));

		expect(results.filter((result) => result !== undefined)).toHaveLength(1);
	});

	it("forgets a flow once its TTL has passed", async () => {
		const short = createRedisSignInFlowStore(redis, { keyPrefix, ttlSeconds: 1 });
		const state = random();
		await short.save(state, flow());

		await new Promise((resolve) => setTimeout(resolve, 1100));

		expect(await short.take(state)).toBeUndefined();
	});

	it("never overwrites a pending flow", async () => {
		const state = random();
		const first = flow();
		await flows.save(state, first);

		await expect(flows.save(state, flow())).rejects.toThrow(/collision/);
		expect(await flows.take(state)).toEqual(first);
	});

	it("returns undefined for an unknown, empty, oversized or corrupt state", async () => {
		const corrupt = random();
		await redis.set(signInFlowKey(keyPrefix, corrupt), "{not json", "EX", 60);

		for (const state of [random(), "", "s".repeat(257), corrupt]) {
			expect(await flows.take(state)).toBeUndefined();
		}
	});
});
