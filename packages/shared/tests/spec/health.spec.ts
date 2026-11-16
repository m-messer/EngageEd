import { describe, expect, it } from "vitest";
import { errorResponseSchema } from "../../src/errors.js";
import {
	healthEndpointResponseSchema,
	healthOkResponseSchema,
	healthUnavailableResponseSchema,
} from "../../src/health.js";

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

describe("healthEndpointResponseSchema", () => {
	it("keeps the checks of a healthy response", () => {
		const body = { status: "ok", checks: { postgres: "ok", redis: "ok" } };

		expect(healthEndpointResponseSchema.parse(body)).toEqual(body);
	});

	it("accepts an unavailable response", () => {
		const body = {
			error: "Dependency unavailable: postgres",
			status: "unavailable",
			checks: { postgres: "unavailable", redis: "ok" },
		};

		expect(healthEndpointResponseSchema.parse(body)).toEqual(body);
	});

	it("rejects a bare ok status", () => {
		expect(healthEndpointResponseSchema.safeParse({ status: "ok" }).success).toBe(false);
	});

	it("makes an unavailable response a valid error body", () => {
		const body = {
			error: "Dependency unavailable: redis",
			status: "unavailable",
			checks: { postgres: "ok", redis: "unavailable" },
		};

		expect(errorResponseSchema.safeParse(body).success).toBe(true);
	});
});
