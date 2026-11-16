import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config";

describe("loadConfig", () => {
	it("defaults to the compose stack as seen from the host", () => {
		expect(loadConfig({})).toEqual({
			port: 3000,
			databaseUrl: "postgres://engageed:engageed@localhost:5432/engageed",
			redisUrl: "redis://localhost:6379",
		});
	});

	it("reads the values from the environment", () => {
		const config = loadConfig({
			PORT: "4000",
			DATABASE_URL: "postgres://app:pw@postgres:5432/app",
			REDIS_URL: "redis://valkey:6379",
		});

		expect(config).toEqual({
			port: 4000,
			databaseUrl: "postgres://app:pw@postgres:5432/app",
			redisUrl: "redis://valkey:6379",
		});
	});

	it("rejects a port that is not a number", () => {
		expect(() => loadConfig({ PORT: "http" })).toThrow("Invalid environment variables: PORT");
	});

	it("names the bad variable without repeating its value", () => {
		const attempt = () => loadConfig({ DATABASE_URL: "not a url with hunter2 in it" });

		expect(attempt).toThrow("Invalid environment variables: DATABASE_URL");
		expect(attempt).not.toThrow(/hunter2/);
	});
});
