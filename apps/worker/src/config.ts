import { z } from "zod";

// The defaults reach the compose stack's published ports from the host.
// Inside the stack, docker-compose.yml sets these to the service names.
const envSchema = z.object({
	REDIS_URL: z.url().default("redis://localhost:6379"),
	DATABASE_URL: z.url().default("postgres://engageed:engageed@localhost:5432/engageed"),
	// How many results jobs one worker tallies at once (ADR-009).
	RESULTS_CONCURRENCY: z.coerce.number().int().min(1).default(4),
});

export type Config = {
	redisUrl: string;
	databaseUrl: string;
	resultsConcurrency: number;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	const parsed = envSchema.safeParse(env);
	if (!parsed.success) {
		// Name the variables only: their values may hold credentials.
		const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
		throw new Error(`Invalid environment variables: ${names.join(", ")}`);
	}
	return {
		redisUrl: parsed.data.REDIS_URL,
		databaseUrl: parsed.data.DATABASE_URL,
		resultsConcurrency: parsed.data.RESULTS_CONCURRENCY,
	};
}
