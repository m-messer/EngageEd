import { describe, expect, it, vi } from "vitest";
import { createHealthCheck, type HealthChange } from "../../../src/services/health";

const up = async () => "PONG";
const down = (message = "down") => () => Promise.reject(new Error(message));

describe("createHealthCheck", () => {
	it("reports healthy when every probe resolves", async () => {
		const report = await createHealthCheck({ postgres: up, redis: up })();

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

		await createHealthCheck({ postgres: slow("postgres"), redis: slow("redis") })();

		expect(order.slice(0, 2)).toEqual(["postgres:start", "redis:start"]);
	});

	it("treats a probe that throws synchronously as unavailable", async () => {
		const onChange = vi.fn();
		const check = createHealthCheck(
			{
				postgres: () => {
					throw new Error("pool is closed");
				},
				redis: up,
			},
			{ onChange },
		);

		const report = await check();

		expect(report.healthy).toBe(false);
		expect(report.body.checks).toEqual({ postgres: "unavailable", redis: "ok" });
		expect(onChange).toHaveBeenCalledTimes(1);
	});

	it("treats a probe that outlives the timeout as unavailable", async () => {
		const onChange = vi.fn();
		const report = await createHealthCheck(
			{ postgres: up, redis: () => new Promise(() => undefined) },
			{ timeoutMs: 20, onChange },
		)();

		expect(report.healthy).toBe(false);
		expect(report.body.checks).toEqual({ postgres: "ok", redis: "unavailable" });
		expect(onChange).toHaveBeenCalledWith({
			dependency: "redis",
			state: "down",
			error: expect.any(Error),
		});
	});

	it("keeps the cause out of the response body", async () => {
		const report = await createHealthCheck(
			{ postgres: down("password authentication failed"), redis: up },
			{ onChange: () => undefined },
		)();

		expect(JSON.stringify(report.body)).not.toContain("password");
	});
});

describe("createHealthCheck state changes", () => {
	it("says nothing while everything stays up", async () => {
		const onChange = vi.fn();
		const check = createHealthCheck({ postgres: up, redis: up }, { onChange });

		await check();
		await check();

		expect(onChange).not.toHaveBeenCalled();
	});

	it("reports a failure once, however many requests see it, then the recovery once", async () => {
		const changes: HealthChange[] = [];
		let redisUp = true;
		const check = createHealthCheck(
			{ postgres: up, redis: () => (redisUp ? up() : down("ECONNREFUSED")()) },
			{ onChange: (change) => changes.push(change) },
		);

		await check();
		redisUp = false;
		await check();
		await check();
		await Promise.all([check(), check(), check()]);
		redisUp = true;
		await check();
		await check();
		redisUp = false;
		await check();

		expect(changes).toEqual([
			{ dependency: "redis", state: "down", error: expect.objectContaining({ message: "ECONNREFUSED" }) },
			{ dependency: "redis", state: "up" },
			{ dependency: "redis", state: "down", error: expect.any(Error) },
		]);
	});

	it("reports a dependency that is down from the first request", async () => {
		const onChange = vi.fn();
		const check = createHealthCheck({ postgres: down(), redis: up }, { onChange });

		await check();
		await check();

		expect(onChange).toHaveBeenCalledTimes(1);
		expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ dependency: "postgres", state: "down" }));
	});

	it("tracks each dependency on its own", async () => {
		const changes: HealthChange[] = [];
		let postgresUp = false;
		const check = createHealthCheck(
			{ postgres: () => (postgresUp ? up() : down()()), redis: down() },
			{ onChange: (change) => changes.push(change) },
		);

		await check();
		postgresUp = true;
		await check();

		expect(changes.map(({ dependency, state }) => `${dependency}:${state}`)).toEqual([
			"postgres:down",
			"redis:down",
			"postgres:up",
		]);
	});

	it("logs through console by default, on changes only", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		let redisUp = false;
		const check = createHealthCheck({ postgres: up, redis: () => (redisUp ? up() : down("refused")()) });

		await check();
		await check();
		await check();
		redisUp = true;
		await check();

		expect(error).toHaveBeenCalledTimes(1);
		expect(error).toHaveBeenCalledWith("health: redis check failed: refused");
		expect(log).toHaveBeenCalledTimes(1);
		expect(log).toHaveBeenCalledWith("health: redis is available again");
		error.mockRestore();
		log.mockRestore();
	});
});
