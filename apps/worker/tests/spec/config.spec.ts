import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config";

describe("loadConfig", () => {
	it("defaults to the compose stack as seen from the host", () => {
		expect(loadConfig({})).toEqual({
			redisUrl: "redis://localhost:6379",
		});
	});

	it("reads the values from the environment", () => {
		const config = loadConfig({
			REDIS_URL: "redis://valkey:6379",
		});

		expect(config).toEqual({
			redisUrl: "redis://valkey:6379",
		});
	});

	it("ignores DATABASE_URL, which it does not use yet, even when it is not a URL", () => {
		expect(loadConfig({ DATABASE_URL: "not a url" })).toEqual({ redisUrl: "redis://localhost:6379" });
	});

	it("names the bad variable without repeating its value", () => {
		const attempt = () => loadConfig({ REDIS_URL: "not a url with hunter2 in it" });

		expect(attempt).toThrow("Invalid environment variables: REDIS_URL");
		expect(attempt).not.toThrow(/hunter2/);
	});
});
