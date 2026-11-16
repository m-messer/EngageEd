import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { healthOkResponseSchema, healthUnavailableResponseSchema } from "@engageed/shared";
import { createApp } from "../../src/app";
import type { HealthProbes } from "../../src/services/health";

const up = async () => undefined;

function appWith(probes: Partial<HealthProbes>, onFailure = vi.fn()) {
	return createApp({
		health: {
			probes: { postgres: up, redis: up, ...probes },
			options: { timeoutMs: 50, onFailure },
		},
	});
}

describe("app", () => {
	it("responds on the root route", async () => {
		const res = await request(appWith({})).get("/");

		expect(res.status).toBe(200);
		expect(res.text).toBe("Hello, TypeScript Express!");
	});
});

describe("GET /health", () => {
	it("returns 200 when Postgres and Redis both answer", async () => {
		const res = await request(appWith({})).get("/health");

		expect(res.status).toBe(200);
		expect(res.body).toEqual({ status: "ok", checks: { postgres: "ok", redis: "ok" } });
		expect(healthOkResponseSchema.safeParse(res.body).success).toBe(true);
	});

	it("returns 503 naming postgres when the database is down", async () => {
		const secret = "connect ECONNREFUSED postgres://engageed:hunter2@db.internal:5432/engageed";
		const onFailure = vi.fn();
		const app = appWith({ postgres: () => Promise.reject(new Error(secret)) }, onFailure);

		const res = await request(app).get("/health");

		expect(res.status).toBe(503);
		expect(res.type).toBe("application/json");
		expect(res.body).toEqual({
			error: "Dependency unavailable: postgres",
			status: "unavailable",
			checks: { postgres: "unavailable", redis: "ok" },
		});
		expect(healthUnavailableResponseSchema.safeParse(res.body).success).toBe(true);
		expect(res.text).not.toContain("hunter2");
		expect(res.text).not.toContain("ECONNREFUSED");
		expect(res.text).not.toContain("db.internal");
		expect(onFailure).toHaveBeenCalledWith("postgres", expect.any(Error));
	});

	it("returns 503 naming redis when Redis is down", async () => {
		const secret = "connect ECONNREFUSED redis://:hunter2@cache.internal:6379";
		const onFailure = vi.fn();
		const app = appWith({ redis: () => Promise.reject(new Error(secret)) }, onFailure);

		const res = await request(app).get("/health");

		expect(res.status).toBe(503);
		expect(res.type).toBe("application/json");
		expect(res.body).toEqual({
			error: "Dependency unavailable: redis",
			status: "unavailable",
			checks: { postgres: "ok", redis: "unavailable" },
		});
		expect(healthUnavailableResponseSchema.safeParse(res.body).success).toBe(true);
		expect(res.text).not.toContain("hunter2");
		expect(res.text).not.toContain("ECONNREFUSED");
		expect(res.text).not.toContain("cache.internal");
		expect(onFailure).toHaveBeenCalledWith("redis", expect.any(Error));
	});

	it("returns 503 naming both when both are down", async () => {
		const down = () => Promise.reject(new Error("down"));

		const res = await request(appWith({ postgres: down, redis: down })).get("/health");

		expect(res.status).toBe(503);
		expect(res.body).toEqual({
			error: "Dependency unavailable: postgres, redis",
			status: "unavailable",
			checks: { postgres: "unavailable", redis: "unavailable" },
		});
	});

	it("answers within the timeout when a dependency hangs", async () => {
		const hang = () => new Promise<never>(() => undefined);
		const started = Date.now();

		const res = await request(appWith({ redis: hang })).get("/health");

		expect(res.status).toBe(503);
		expect(res.body.checks).toEqual({ postgres: "ok", redis: "unavailable" });
		expect(Date.now() - started).toBeLessThan(1000);
	});
});
