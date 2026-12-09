import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { MATHS_EXPRESSION_TRANSPORTS, type MathsExpressionTransport } from "@engageed/checkers";
import { z } from "zod";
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
	// The maths expression checker's container (ADR-012). The default is the
	// opt-in test publish on the host; compose sets the service name.
	CHECKER_MATHS_EXPRESSION_URL: z.url().default("http://localhost:8090"),
	// How the worker reaches it: through the Lambda emulator the bundled
	// container runs, or "http" for µEd posted straight to <url>/evaluate, as a
	// deployment behind an HTTP gateway takes it (ADR-012).
	CHECKER_MATHS_EXPRESSION_TRANSPORT: z.enum(MATHS_EXPRESSION_TRANSPORTS).default("lambda-emulator"),
	// The STACK API's container (ADR-012). The default is the opt-in test
	// publish on the host; compose sets the service name.
	CHECKER_STACK_URL: z.url().default("http://localhost:8091"),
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
	checkerMathsExpressionUrl: string;
	checkerStackUrl: string;
	checkerMathsExpressionTransport: MathsExpressionTransport;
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

export function loadConfig(env: NodeJS.ProcessEnv = withEnvFile(process.env, ENV_FILE)): Config {
	const parsed = envSchema.safeParse(env);
	if (!parsed.success) {
		// Name the variables only: their values may hold credentials.
		const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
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
		checkerMathsExpressionUrl: parsed.data.CHECKER_MATHS_EXPRESSION_URL,
		checkerStackUrl: parsed.data.CHECKER_STACK_URL,
		checkerMathsExpressionTransport: parsed.data.CHECKER_MATHS_EXPRESSION_TRANSPORT,
	};
}
