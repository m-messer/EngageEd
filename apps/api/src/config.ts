import { z } from "zod";
import { DEFAULT_SESSION_MAX_AGE_SECONDS } from "./services/sessions";

/** "true"/"false" (or "1"/"0"); z.coerce.boolean would read "false" as true. */
const booleanFlag = z
	.enum(["true", "false", "1", "0"])
	.transform((value) => value === "true" || value === "1");

const positiveInt = z.coerce.number().int().min(1);

/**
 * Express's `trust proxy` setting: "false" (the default) ignores
 * X-Forwarded-For, a number trusts that many proxy hops in front of the API,
 * and anything else is a comma-separated list of trusted proxy addresses or
 * subnets, which Express parses. "true" (trust every hop) is refused, since it
 * lets any client choose its own address.
 */
const trustProxy = z
	.string()
	.trim()
	.refine((value) => value !== "true", "trust every hop")
	.transform((value): number | string | false => {
		if (value === "false" || value === "0") {
			return false;
		}
		return /^\d+$/.test(value) ? Number(value) : value;
	});

// The defaults reach the compose stack's published ports from the host.
// Inside the stack, docker-compose.yml sets these to the service names.
const envSchema = z.object({
	PORT: z.coerce.number().int().min(1).max(65535).default(3000),
	DATABASE_URL: z.url().default("postgres://engageed:engageed@localhost:5432/engageed"),
	REDIS_URL: z.url().default("redis://localhost:6379"),
	TRUST_PROXY: trustProxy.default(false),
	COOKIE_SECURE: booleanFlag.default(false),
	SESSION_TTL_SECONDS: positiveInt.default(7 * 24 * 60 * 60),
	SESSION_MAX_AGE_SECONDS: positiveInt.default(DEFAULT_SESSION_MAX_AGE_SECONDS),
	// Rate limits. The per-(email, IP) limit is what stops password guessing
	// against one account, so it is tight. The per-IP limits only cap one
	// address's total, and a whole lecture hall or staff room can share one
	// campus NAT address: hundreds of instructors signing in or registering at
	// once must not lock each other out. So they are loose, at the cost of
	// letting one address try up to 300 passwords per window spread across
	// different accounts (still at most 5 per account).
	LOGIN_MAX_FAILURES: positiveInt.default(5),
	LOGIN_MAX_FAILURES_PER_IP: positiveInt.default(300),
	LOGIN_WINDOW_SECONDS: positiveInt.default(15 * 60),
	REGISTER_MAX_PER_IP: positiveInt.default(100),
	REGISTER_WINDOW_SECONDS: positiveInt.default(60 * 60),
});

export type RateLimitConfig = {
	/** Failed sign-ins allowed per (email, client IP) in one window. */
	loginMaxFailures: number;
	/** Failed sign-ins allowed per client IP, whatever the email, in one window. */
	loginMaxFailuresPerIp: number;
	loginWindowSeconds: number;
	/** Registration attempts allowed per client IP in one window. */
	registerMaxPerIp: number;
	registerWindowSeconds: number;
};

export type Config = {
	port: number;
	databaseUrl: string;
	redisUrl: string;
	/** Passed to Express's `trust proxy`; false ignores X-Forwarded-For. */
	trustProxy: number | string | false;
	/** Marks the session cookie Secure. Must be true anywhere served over HTTPS. */
	cookieSecure: boolean;
	/** Idle lifetime of a session; every authenticated request restarts it. */
	sessionTtlSeconds: number;
	/** Absolute lifetime of a session from sign-in, however active it is. */
	sessionMaxAgeSeconds: number;
	rateLimits: RateLimitConfig;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
	// An empty variable counts as unset, so compose can pass through optional
	// settings with `${NAME:-}` without repeating the defaults here.
	const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
	const parsed = envSchema.safeParse(present);
	if (!parsed.success) {
		// Name the variables only: their values may hold credentials.
		const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
		throw new Error(`Invalid environment variables: ${names.join(", ")}`);
	}
	const data = parsed.data;
	return {
		port: data.PORT,
		databaseUrl: data.DATABASE_URL,
		redisUrl: data.REDIS_URL,
		trustProxy: data.TRUST_PROXY,
		cookieSecure: data.COOKIE_SECURE,
		sessionTtlSeconds: data.SESSION_TTL_SECONDS,
		sessionMaxAgeSeconds: data.SESSION_MAX_AGE_SECONDS,
		rateLimits: {
			loginMaxFailures: data.LOGIN_MAX_FAILURES,
			loginMaxFailuresPerIp: data.LOGIN_MAX_FAILURES_PER_IP,
			loginWindowSeconds: data.LOGIN_WINDOW_SECONDS,
			registerMaxPerIp: data.REGISTER_MAX_PER_IP,
			registerWindowSeconds: data.REGISTER_WINDOW_SECONDS,
		},
	};
}
