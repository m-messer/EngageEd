import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ENV_FILE, loadConfig, withEnvFile } from "../../src/config";

const DEFAULTS = {
	redisUrl: "redis://localhost:6379",
	// The same default as the API's DATABASE_URL: the compose Postgres from the host.
	databaseUrl: "postgres://engageed:engageed@localhost:5432/engageed",
	resultsConcurrency: 4,
	databasePoolMax: 10,
	resultsKeepCompletedJobs: 1000,
	resultsKeepFailedSeconds: 24 * 60 * 60,
};

describe("loadConfig", () => {
	it("defaults to the compose stack as seen from the host", () => {
		expect(loadConfig({})).toEqual(DEFAULTS);
	});

	it("reads the values from the environment", () => {
		const config = loadConfig({
			REDIS_URL: "redis://valkey:6379",
			DATABASE_URL: "postgres://engageed:secret@postgres:5432/engageed",
			RESULTS_CONCURRENCY: "8",
			DATABASE_POOL_MAX: "20",
			RESULTS_KEEP_COMPLETED_JOBS: "50",
			RESULTS_KEEP_FAILED_SECONDS: "3600",
		});

		expect(config).toEqual({
			redisUrl: "redis://valkey:6379",
			databaseUrl: "postgres://engageed:secret@postgres:5432/engageed",
			resultsConcurrency: 8,
			databasePoolMax: 20,
			resultsKeepCompletedJobs: 50,
			resultsKeepFailedSeconds: 3600,
		});
	});

	it("accepts a concurrency of 1", () => {
		expect(loadConfig({ RESULTS_CONCURRENCY: "1" })).toMatchObject({ resultsConcurrency: 1 });
	});

	for (const value of ["0", "-1", "1.5", "four", ""]) {
		it(`refuses RESULTS_CONCURRENCY=${JSON.stringify(value)}`, () => {
			expect(() => loadConfig({ RESULTS_CONCURRENCY: value })).toThrow("Invalid environment variables: RESULTS_CONCURRENCY");
		});
	}

	it("accepts keeping no completed jobs", () => {
		expect(loadConfig({ RESULTS_KEEP_COMPLETED_JOBS: "0" })).toMatchObject({ resultsKeepCompletedJobs: 0 });
	});

	for (const [name, values] of [
		["DATABASE_POOL_MAX", ["0", "-1", "1.5", "ten", ""]],
		["RESULTS_KEEP_COMPLETED_JOBS", ["-1", "1.5", "all", ""]],
		["RESULTS_KEEP_FAILED_SECONDS", ["0", "-1", "1.5", "a day", ""]],
	] as const) {
		for (const value of values) {
			it(`refuses ${name}=${JSON.stringify(value)}`, () => {
				expect(() => loadConfig({ [name]: value })).toThrow(`Invalid environment variables: ${name}`);
			});
		}
	}

	it("names the bad variable without repeating its value", () => {
		const attempt = () => loadConfig({ REDIS_URL: "not a url with hunter2 in it" });

		expect(attempt).toThrow("Invalid environment variables: REDIS_URL");
		expect(attempt).not.toThrow(/hunter2/);
	});

	it("names a bad DATABASE_URL without repeating it, since it holds the password", () => {
		const attempt = () => loadConfig({ DATABASE_URL: "not a url with hunter2 in it" });

		expect(attempt).toThrow("Invalid environment variables: DATABASE_URL");
		expect(attempt).not.toThrow(/hunter2/);
	});
});

describe("withEnvFile", () => {
	function envFile(text: string): string {
		const path = join(mkdtempSync(join(tmpdir(), "engageed-env-")), ".env");
		writeFileSync(path, text);
		return path;
	}

	it("is the .env at the root of the repository", () => {
		expect(ENV_FILE).toBe(resolve(__dirname, "../../../../.env"));
	});

	it("adds the variables in the file", () => {
		const path = envFile("REDIS_URL=redis://from-file:6379\n# a comment\nDATABASE_URL=\"postgres://u:p@from-file:5432/db\"\n");

		expect(withEnvFile({}, path)).toEqual({
			REDIS_URL: "redis://from-file:6379",
			DATABASE_URL: "postgres://u:p@from-file:5432/db",
		});
	});

	it("keeps a variable already set over the file's", () => {
		const path = envFile("REDIS_URL=redis://from-file:6379\n");

		expect(withEnvFile({ REDIS_URL: "redis://from-shell:6379" }, path)).toEqual({ REDIS_URL: "redis://from-shell:6379" });
	});

	it("leaves the environment as it is when there is no file", () => {
		const env = { REDIS_URL: "redis://from-shell:6379" };

		expect(withEnvFile(env, join(tmpdir(), "no-such-dir-engageed", ".env"))).toEqual(env);
	});
});
