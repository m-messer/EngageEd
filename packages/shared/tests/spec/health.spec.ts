import { describe, expect, it } from "vitest";
import {
	healthOkResponseSchema,
	healthResponseSchema,
	healthUnavailableResponseSchema,
} from "../../src/health.js";

describe("healthResponseSchema", () => {
	it("accepts a healthy response", () => {
		expect(healthResponseSchema.parse({ status: "ok" })).toEqual({ status: "ok" });
	});

	it("rejects any other status", () => {
		expect(healthResponseSchema.safeParse({ status: "down" }).success).toBe(false);
	});
});

describe("healthOkResponseSchema", () => {
	it("accepts a response in which every dependency is ok", () => {
		const body = { status: "ok", checks: { postgres: "ok", redis: "ok" } };

		expect(healthOkResponseSchema.parse(body)).toEqual(body);
	});

	it("rejects a response without the checks", () => {
		expect(healthOkResponseSchema.safeParse({ status: "ok" }).success).toBe(false);
	});

	it("rejects a response that leaves a dependency out", () => {
		const body = { status: "ok", checks: { postgres: "ok" } };

		expect(healthOkResponseSchema.safeParse(body).success).toBe(false);
	});

	it("rejects an ok status with an unavailable dependency", () => {
		const body = { status: "ok", checks: { postgres: "ok", redis: "unavailable" } };

		expect(healthOkResponseSchema.safeParse(body).success).toBe(false);
	});
});

describe("healthUnavailableResponseSchema", () => {
	it("accepts a response that names the failed dependency", () => {
		const body = {
			error: "Dependency unavailable: redis",
			status: "unavailable",
			checks: { postgres: "ok", redis: "unavailable" },
		};

		expect(healthUnavailableResponseSchema.parse(body)).toEqual(body);
	});

	it("rejects a response without an error message", () => {
		const body = { status: "unavailable", checks: { postgres: "ok", redis: "unavailable" } };

		expect(healthUnavailableResponseSchema.safeParse(body).success).toBe(false);
	});

	it("rejects a response in which nothing is unavailable", () => {
		const body = {
			error: "Dependency unavailable",
			status: "unavailable",
			checks: { postgres: "ok", redis: "ok" },
		};

		expect(healthUnavailableResponseSchema.safeParse(body).success).toBe(false);
	});

	it("rejects an unknown dependency status", () => {
		const body = {
			error: "Dependency unavailable: redis",
			status: "unavailable",
			checks: { postgres: "ok", redis: "ECONNREFUSED 10.0.0.5:6379" },
		};

		expect(healthUnavailableResponseSchema.safeParse(body).success).toBe(false);
	});
});
