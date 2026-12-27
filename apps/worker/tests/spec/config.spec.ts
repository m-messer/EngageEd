import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { generateKeyPair } from "@engageed/plugin-archive";
import { ENV_FILE, loadConfig, withEnvFile } from "../../src/config";

const DEFAULTS = {
	redisUrl: "redis://localhost:6379",
	// The same default as the API's DATABASE_URL: the compose Postgres from the host.
	databaseUrl: "postgres://engageed:engageed@localhost:5432/engageed",
	resultsConcurrency: 4,
	databasePoolMax: 10,
	resultsKeepCompletedJobs: 1000,
	resultsKeepFailedSeconds: 24 * 60 * 60,
	// F12 (ADR-012, ADR-013): how many answers one worker checks at once, each checker call's time limit, and each job's budget across its calls.
	evaluateConcurrency: 2,
	checkerTimeoutMs: 5000,
	evaluateJobBudgetMs: 20000,
	// F14 (ADR-015): each checked plugin's CHECKER_<envName>_* variables, as set; none are. The plugin's options fill the defaults (the maths expression checker's container on the dev publish, the STACK API on the test publish, the Lambda emulator transport) when it makes its checker.
	checkerConfigByType: { "io.github.m-messer.engageed.maths-expression": {}, "io.github.m-messer.engageed.stack": {} },
	// F15 (ADR-016): the keys installed plugins may be signed with, and every CHECKER_* variable that is set, for those installed later.
	pluginTrustedKeys: [],
	checkerVariables: {},
	// F15: no host is allowed in an installed plugin's checker settings.
	pluginCheckerHosts: [],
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
			EVALUATE_CONCURRENCY: "3",
			CHECKER_TIMEOUT_MS: "2500",
			EVALUATE_JOB_BUDGET_MS: "12000",
			CHECKER_MATHS_EXPRESSION_URL: "http://checker-maths-expression:8080",
			CHECKER_STACK_URL: "http://checker-stack:80",
			CHECKER_MATHS_EXPRESSION_TRANSPORT: "http",
		});

		expect(config).toEqual({
			redisUrl: "redis://valkey:6379",
			databaseUrl: "postgres://engageed:secret@postgres:5432/engageed",
			resultsConcurrency: 8,
			databasePoolMax: 20,
			resultsKeepCompletedJobs: 50,
			resultsKeepFailedSeconds: 3600,
			evaluateConcurrency: 3,
			checkerTimeoutMs: 2500,
			evaluateJobBudgetMs: 12000,
			checkerConfigByType: {
				"io.github.m-messer.engageed.maths-expression": { URL: "http://checker-maths-expression:8080", TRANSPORT: "http" },
				"io.github.m-messer.engageed.stack": { URL: "http://checker-stack:80" },
			},
			pluginTrustedKeys: [],
			pluginCheckerHosts: [],
			checkerVariables: {
				CHECKER_TIMEOUT_MS: "2500",
				CHECKER_MATHS_EXPRESSION_URL: "http://checker-maths-expression:8080",
				CHECKER_STACK_URL: "http://checker-stack:80",
				CHECKER_MATHS_EXPRESSION_TRANSPORT: "http",
			},
		});
	});

	it("accepts checking one answer at a time", () => {
		expect(loadConfig({ EVALUATE_CONCURRENCY: "1" })).toMatchObject({ evaluateConcurrency: 1 });
	});

	it("leaves the results settings alone when only the checking settings are given", () => {
		expect(loadConfig({ EVALUATE_CONCURRENCY: "6", CHECKER_TIMEOUT_MS: "800" })).toEqual({
			...DEFAULTS,
			evaluateConcurrency: 6,
			checkerTimeoutMs: 800,
			checkerVariables: { CHECKER_TIMEOUT_MS: "800" },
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
		// A checker with no time limit could hold a worker for ever (ADR-012).
		["EVALUATE_CONCURRENCY", ["0", "-1", "1.5", "two", ""]],
		["CHECKER_TIMEOUT_MS", ["0", "-1", "1.5", "5s", ""]],
		["EVALUATE_JOB_BUDGET_MS", ["0", "-1", "1.5", "20s", ""]],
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

	it("refuses a CHECKER_MATHS_EXPRESSION_URL that is not a URL", () => {
		expect(() => loadConfig({ CHECKER_MATHS_EXPRESSION_URL: "checker" })).toThrow(
			"Invalid environment variables: CHECKER_MATHS_EXPRESSION_URL",
		);
	});

	it("refuses a CHECKER_STACK_URL that is not a URL", () => {
		expect(() => loadConfig({ CHECKER_STACK_URL: "checker" })).toThrow("Invalid environment variables: CHECKER_STACK_URL");
	});
	for (const value of ["lambda", "HTTP", "https", ""]) {
		it(`refuses CHECKER_MATHS_EXPRESSION_TRANSPORT=${JSON.stringify(value)}`, () => {
			expect(() => loadConfig({ CHECKER_MATHS_EXPRESSION_TRANSPORT: value })).toThrow(
				"Invalid environment variables: CHECKER_MATHS_EXPRESSION_TRANSPORT",
			);
		});
	}

	it("names a bad DATABASE_URL without repeating it, since it holds the password", () => {
		const attempt = () => loadConfig({ DATABASE_URL: "not a url with hunter2 in it" });

		expect(attempt).toThrow("Invalid environment variables: DATABASE_URL");
		expect(attempt).not.toThrow(/hunter2/);
	});
});

describe("PLUGIN_TRUSTED_KEYS", () => {
	const { publicKey } = generateKeyPair();

	it("lists the publishers' keys, as the API reads them", () => {
		expect(loadConfig({ PLUGIN_TRUSTED_KEYS: `example-2026:org.example:${publicKey}` }).pluginTrustedKeys).toEqual([
			{ keyId: "example-2026", idPrefix: "org.example", publicKey },
		]);
	});

	it("trusts nobody when it is empty, as compose passes it", () => {
		expect(loadConfig({ PLUGIN_TRUSTED_KEYS: "" }).pluginTrustedKeys).toEqual([]);
	});

	it("stops the worker when it is malformed, naming the setting and not the key", () => {
		const attempt = () => loadConfig({ PLUGIN_TRUSTED_KEYS: `example-2026:${publicKey}` });

		expect(attempt).toThrow("Invalid environment variables: PLUGIN_TRUSTED_KEYS");
		expect(attempt).not.toThrow(publicKey);
	});
});

// F15, slice checker-settings (ADR-016): the worker builds installed
// plugins' checkers too, so it reads the hosts their settings may name.
describe("PLUGIN_CHECKER_HOSTS", () => {
	it("lists the hosts, as the API reads them", () => {
		expect(loadConfig({ PLUGIN_CHECKER_HOSTS: " checker.example.org , Grader.Example.Org " }).pluginCheckerHosts).toEqual([
			"checker.example.org",
			"grader.example.org",
		]);
	});

	it("allows no host when it is empty, as compose passes it", () => {
		expect(loadConfig({ PLUGIN_CHECKER_HOSTS: "" }).pluginCheckerHosts).toEqual([]);
	});

	it("stops the worker when an entry is malformed, naming the setting and the entry's place, not the entry", () => {
		const attempt = () => loadConfig({ PLUGIN_CHECKER_HOSTS: "checker.example.org,https://grader.example.org/check" });

		expect(attempt).toThrow("Invalid environment variables: PLUGIN_CHECKER_HOSTS");
		expect(attempt).toThrow("entry 2");
		expect(attempt).not.toThrow("grader.example.org");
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
