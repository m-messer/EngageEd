import { z } from "zod";

// The defaults reach the compose stack's published ports from the host.
// Inside the stack, docker-compose.yml sets these to the service names.
const envSchema = z.object({
	DATABASE_URL: z.url().default("postgres://engageed:engageed@localhost:5432/engageed"),
	REDIS_URL: z.url().default("redis://localhost:6379"),
});

export type Config = {
	databaseUrl: string;
	redisUrl: string;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	const parsed = envSchema.safeParse(env);
	if (!parsed.success) {
		// Name the variables only: their values may hold credentials.
		const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
		throw new Error(`Invalid environment variables: ${names.join(", ")}`);
	}
	return {
		databaseUrl: parsed.data.DATABASE_URL,
		redisUrl: parsed.data.REDIS_URL,
	};
}
