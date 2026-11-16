import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config";

describe("loadConfig", () => {
	it("defaults to the compose stack as seen from the host", () => {
		expect(loadConfig({})).toEqual({
			databaseUrl: "postgres://engageed:engageed@localhost:5432/engageed",
			redisUrl: "redis://localhost:6379",
		});
	});

	it("reads the values from the environment", () => {
		const config = loadConfig({
			DATABASE_URL: "postgres://app:pw@postgres:5432/app",
			REDIS_URL: "redis://valkey:6379",
		});

		expect(config).toEqual({
			databaseUrl: "postgres://app:pw@postgres:5432/app",
			redisUrl: "redis://valkey:6379",
		});
	});

	it("names the bad variable without repeating its value", () => {
		const attempt = () => loadConfig({ REDIS_URL: "not a url with hunter2 in it" });

		expect(attempt).toThrow("Invalid environment variables: REDIS_URL");
		expect(attempt).not.toThrow(/hunter2/);
	});
});
