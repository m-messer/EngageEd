import { describe, expect, it, vi } from "vitest";
import { checkHealth } from "../../../src/services/health";

const up = async () => "PONG";

describe("checkHealth", () => {
	it("reports healthy when every probe resolves", async () => {
		const report = await checkHealth({ postgres: up, redis: up });

		expect(report).toEqual({
			healthy: true,
			body: { status: "ok", checks: { postgres: "ok", redis: "ok" } },
		});
	});

	it("runs the probes in parallel", async () => {
		const order: string[] = [];
		const slow = (name: string) => async () => {
			order.push(`${name}:start`);
			await new Promise((resolve) => setTimeout(resolve, 20));
			order.push(`${name}:end`);
		};

		await checkHealth({ postgres: slow("postgres"), redis: slow("redis") });

		expect(order.slice(0, 2)).toEqual(["postgres:start", "redis:start"]);
	});

	it("treats a probe that throws synchronously as unavailable", async () => {
		const onFailure = vi.fn();
		const report = await checkHealth(
			{
				postgres: () => {
					throw new Error("pool is closed");
				},
				redis: up,
			},
			{ onFailure },
		);

		expect(report.healthy).toBe(false);
		expect(report.body.checks).toEqual({ postgres: "unavailable", redis: "ok" });
		expect(onFailure).toHaveBeenCalledTimes(1);
	});

	it("treats a probe that outlives the timeout as unavailable", async () => {
		const onFailure = vi.fn();
		const report = await checkHealth(
			{ postgres: up, redis: () => new Promise(() => undefined) },
			{ timeoutMs: 20, onFailure },
		);

		expect(report.healthy).toBe(false);
		expect(report.body.checks).toEqual({ postgres: "ok", redis: "unavailable" });
		expect(onFailure).toHaveBeenCalledWith("redis", expect.any(Error));
	});

	it("keeps the cause out of the response body", async () => {
		const report = await checkHealth(
			{ postgres: () => Promise.reject(new Error("password authentication failed")), redis: up },
			{ onFailure: () => undefined },
		);

		expect(JSON.stringify(report.body)).not.toContain("password");
	});
});
