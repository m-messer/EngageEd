import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";
import {
	type CheckedPart,
	type CheckerConfigByType,
	createServerRegistry,
	type ServerQuestionPlugin,
	type ServerRegistry,
} from "@engageed/plugin-sdk/server";
import type { TrustedKey } from "@engageed/plugin-archive";
import { PLUGINS } from "@engageed/plugins";
import { DEFAULT_RESULTS_RETENTION } from "./worker";

const positiveInt = z.coerce.number().int().min(1);
/** Digits only: z.coerce.number would read an empty value as 0. */
const nonNegativeInt = z.string().regex(/^\d+$/).transform(Number);

// Every setting is read from the environment. The defaults only apply when a
// variable is unset: the URLs reach the compose stack's published ports from
// the host, and inside the stack docker-compose.yml sets them to the service
// names.
const envSchema = z.object({
	REDIS_URL: z.url().default("redis://localhost:6379"),
	DATABASE_URL: z.url().default("postgres://engageed:engageed@localhost:5432/engageed"),
	// The most Postgres connections the worker opens; pg's own default.
	DATABASE_POOL_MAX: positiveInt.default(10),
	// How many results jobs one worker tallies at once (ADR-009).
	RESULTS_CONCURRENCY: positiveInt.default(4),
	// Finished results jobs BullMQ keeps in Valkey, so it stays bounded: the
	// latest completed ones by count, and failed ones for a while to look into.
	RESULTS_KEEP_COMPLETED_JOBS: nonNegativeInt.default(DEFAULT_RESULTS_RETENTION.completedJobs),
	RESULTS_KEEP_FAILED_SECONDS: positiveInt.default(DEFAULT_RESULTS_RETENTION.failedSeconds),
	// How many answers one worker checks at once (ADR-013).
	EVALUATE_CONCURRENCY: positiveInt.default(2),
	// The time limit of each checker call, in milliseconds (ADR-012).
	CHECKER_TIMEOUT_MS: positiveInt.default(5000),
	// The time one answer check may spend on its checker calls, in milliseconds;
	// grouping stops once it is spent and the answer counts as "Other" (ADR-013).
	EVALUATE_JOB_BUDGET_MS: positiveInt.default(20000),
	// Each checked plugin's checker is configured by its own
	// CHECKER_<envName>_* variables (ADR-015), read below from the installed
	// plugins rather than listed here. Each plugin names its variables and
	// their defaults in its options; the first-party plugins keep the names
	// they had before plugins existed, with defaults that reach the opt-in
	// test publishes on the host.
});

export type Config = {
	redisUrl: string;
	databaseUrl: string;
	databasePoolMax: number;
	resultsConcurrency: number;
	resultsKeepCompletedJobs: number;
	resultsKeepFailedSeconds: number;
	evaluateConcurrency: number;
	checkerTimeoutMs: number;
	evaluateJobBudgetMs: number;
	/**
	 * Each installed checked plugin's configuration, by its type: its
	 * CHECKER_<envName>_* variables that are set, keyed by what follows the
	 * prefix (ADR-015). The plugin's options parse it and fill the defaults.
	 */
	checkerConfigByType: CheckerConfigByType;
	/**
	 * Every CHECKER_* variable that is set, by its whole name, read once at
	 * boot: a plugin installed later finds its own among them (ADR-016).
	 */
	checkerVariables: Readonly<Record<string, string>>;
	/** The publishers' keys that may sign installed plugins (ADR-016), the same as the API's. */
	pluginTrustedKeys: readonly TrustedKey[];
};

/** The repository root's .env, for running the app outside the compose stack. */
export const ENV_FILE = resolve(__dirname, "../../../.env");

/**
 * The environment with the variables of a dotenv file added beneath it: a
 * variable already set keeps its value. Without the file, the environment as
 * it is; a container has none, so it reads only what it was given.
 */
export function withEnvFile(env: NodeJS.ProcessEnv, path: string): NodeJS.ProcessEnv {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return env;
		}
		throw error;
	}
	return { ...parseEnv(text), ...env };
}

/**
 * Each checked plugin's CHECKER_<envName>_* variables among `present`, by
 * its type, keyed by what follows the prefix, and the names of those its
 * options refuse. Only installed plugins' variables are read.
 */
function readCheckerConfig(
	registry: ServerRegistry,
	present: Record<string, string | undefined>,
): { checkerConfigByType: Record<string, Record<string, string>>; invalid: string[] } {
	const checkerConfigByType: Record<string, Record<string, string>> = {};
	const invalid: string[] = [];
	for (const plugin of registry.plugins) {
		const checked: CheckedPart | undefined = plugin.checked;
		if (checked === undefined) {
			continue;
		}
		const prefix = `CHECKER_${checked.envName}_`;
		const slice: Record<string, string> = {};
		for (const [name, value] of Object.entries(present)) {
			if (name.startsWith(prefix) && name.length > prefix.length && value !== undefined) {
				slice[name.slice(prefix.length)] = value;
			}
		}
		const parsed = checked.options.safeParse(slice);
		if (!parsed.success) {
			for (const issue of parsed.error.issues) {
				const key = issue.path[0];
				invalid.push(typeof key === "string" ? `${prefix}${key}` : `${prefix}*`);
			}
		}
		checkerConfigByType[plugin.type] = slice;
	}
	return { checkerConfigByType, invalid };
}

/** Every CHECKER_* variable that is set, by its whole name. */
function readCheckerVariables(present: Record<string, string | undefined>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(present).filter((entry): entry is [string, string] => entry[0].startsWith("CHECKER_") && entry[1] !== undefined),
	);
}

export function loadConfig(
	env: NodeJS.ProcessEnv = withEnvFile(process.env, ENV_FILE),
	plugins: readonly ServerQuestionPlugin[] = PLUGINS,
): Config {
	// Before any plugin's variables are read, so a malformed plugin, or one
	// with no server part, stops the process here too, with the registry's
	// PluginRegistryError naming it.
	const registry = createServerRegistry(plugins);
	const parsed = envSchema.safeParse(env);
	const checkers = readCheckerConfig(registry, env);
	if (!parsed.success || checkers.invalid.length > 0) {
		// Name the variables only: their values may hold credentials.
		const issues = parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join("."));
		const names = [...new Set([...issues, ...checkers.invalid])];
		throw new Error(`Invalid environment variables: ${names.join(", ")}`);
	}
	return {
		redisUrl: parsed.data.REDIS_URL,
		databaseUrl: parsed.data.DATABASE_URL,
		databasePoolMax: parsed.data.DATABASE_POOL_MAX,
		resultsConcurrency: parsed.data.RESULTS_CONCURRENCY,
		resultsKeepCompletedJobs: parsed.data.RESULTS_KEEP_COMPLETED_JOBS,
		resultsKeepFailedSeconds: parsed.data.RESULTS_KEEP_FAILED_SECONDS,
		evaluateConcurrency: parsed.data.EVALUATE_CONCURRENCY,
		checkerTimeoutMs: parsed.data.CHECKER_TIMEOUT_MS,
		evaluateJobBudgetMs: parsed.data.EVALUATE_JOB_BUDGET_MS,
		checkerConfigByType: checkers.checkerConfigByType,
		checkerVariables: readCheckerVariables(env),
		pluginTrustedKeys: [],
	};
}
