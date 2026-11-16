import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import {
	errorResponseSchema,
	healthOkResponseSchema,
	healthUnavailableResponseSchema,
} from "@engageed/shared";
import { createApp } from "../../src/app";
import { createHealthCheck, type HealthChange, type HealthProbes } from "../../src/services/health";
import { TEST_COOKIE, unusedAuth } from "../support/auth";

const up = async () => undefined;

function appWith(probes: Partial<HealthProbes>, onChange = vi.fn<(change: HealthChange) => void>()) {
	return createApp({
		health: createHealthCheck(
			{ postgres: up, redis: up, ...probes },
			{ timeoutMs: 50, onChange },
		),
		auth: unusedAuth,
		cookie: TEST_COOKIE,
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
		const onChange = vi.fn();
		const app = appWith({ postgres: () => Promise.reject(new Error(secret)) }, onChange);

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
		expect(onChange).toHaveBeenCalledWith({
			dependency: "postgres",
			state: "down",
			error: expect.any(Error),
		});
	});

	it("returns 503 naming redis when Redis is down", async () => {
		const secret = "connect ECONNREFUSED redis://:hunter2@cache.internal:6379";
		const onChange = vi.fn();
		const app = appWith({ redis: () => Promise.reject(new Error(secret)) }, onChange);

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
		expect(onChange).toHaveBeenCalledWith({
			dependency: "redis",
			state: "down",
			error: expect.any(Error),
		});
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

describe("error handling", () => {
	it("answers an unknown route with JSON 404", async () => {
		const res = await request(appWith({})).get("/nope");

		expect(res.status).toBe(404);
		expect(res.type).toBe("application/json");
		expect(res.body).toEqual({ error: "Not found" });
		expect(errorResponseSchema.safeParse(res.body).success).toBe(true);
	});

	it("answers an unknown method on a known path with JSON 404", async () => {
		const res = await request(appWith({})).delete("/health");

		expect(res.status).toBe(404);
		expect(res.body).toEqual({ error: "Not found" });
	});

	it("answers a malformed JSON body with JSON 400", async () => {
		const res = await request(appWith({}))
			.post("/nope")
			.set("Content-Type", "application/json")
			.send('{"title": ');

		expect(res.status).toBe(400);
		expect(res.type).toBe("application/json");
		expect(res.body).toEqual({ error: "Malformed JSON body" });
	});

	it("answers a thrown error with a generic JSON 500 and logs the detail only", async () => {
		const log = vi.fn();
		const app = createApp({
			health: async () => {
				throw new Error("pool exploded at 10.0.0.5 with password hunter2");
			},
			auth: unusedAuth,
			cookie: TEST_COOKIE,
			errors: { log },
		});

		const res = await request(app).get("/health");

		expect(res.status).toBe(500);
		expect(res.type).toBe("application/json");
		expect(res.body).toEqual({ error: "Internal server error" });
		expect(res.text).not.toContain("hunter2");
		expect(res.text).not.toContain("10.0.0.5");
		expect(log).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("hunter2") }));
	});
});
