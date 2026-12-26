import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";
import type { QuestionRegistry } from "@engageed/plugin-sdk";
import {
	type CheckedPart,
	type CheckerConfigByType,
	createServerRegistry,
	type ServerQuestionPlugin,
} from "@engageed/plugin-sdk/server";
import { PLUGINS } from "@engageed/plugins";
import { parseTrustedKeys, type TrustedKey } from "@engageed/plugin-archive";
import { DEFAULT_RESULTS_BATCH_MS } from "@engageed/shared";
import { DEFAULT_SESSION_MAX_AGE_SECONDS } from "./services/sessions";

/** "true"/"false" (or "1"/"0"); z.coerce.boolean would read "false" as true. */
const booleanFlag = z
	.enum(["true", "false", "1", "0"])
	.transform((value) => value === "true" || value === "1");

const positiveInt = z.coerce.number().int().min(1);

/** PARTICIPANT_TOKEN_SECRET's default: for the compose stack and tests only, refused with COOKIE_SECURE. */
export const DEV_PARTICIPANT_TOKEN_SECRET = "dev-only-participant-token-secret-not-for-production";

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
	// Sign-in starts allowed per client IP in each window. Each start stores a
	// pending flow in Valkey for ten minutes, so this caps how much one
	// address can make it hold. Loose, because a whole staff room can share
	// one campus NAT address.
	SIGN_IN_MAX_PER_IP: positiveInt.default(300),
	SIGN_IN_WINDOW_SECONDS: positiveInt.default(15 * 60),
	// Students' participant tokens (ADR-008). Every replica must share the
	// secret; the default is refused with COOKIE_SECURE (see loadConfig).
	PARTICIPANT_TOKEN_SECRET: z.string().min(32).default(DEV_PARTICIPANT_TOKEN_SECRET),
	PARTICIPANT_TOKEN_TTL_SECONDS: positiveInt.default(12 * 60 * 60),
	// Joins allowed per client IP in each window. Loose, because a lecture
	// theatre shares one campus NAT address.
	JOIN_MAX_PER_IP: positiveInt.default(1000),
	JOIN_WINDOW_SECONDS: positiveInt.default(5 * 60),
	// Answers allowed per participant in each window: a student changing their
	// mind a few times is well inside it; a script resending is not.
	RESPONSE_MAX_PER_PARTICIPANT: positiveInt.default(30),
	RESPONSE_WINDOW_SECONDS: positiveInt.default(60),
	// Previews allowed per participant in each window (ADR-014): one for each
	// pause in a student's typing, so well above the answers' limit and well
	// below a script.
	PREVIEW_MAX_PER_PARTICIPANT: positiveInt.default(120),
	PREVIEW_WINDOW_SECONDS: positiveInt.default(60),
	// How long a results job waits before the worker tallies (ADR-009), so a
	// burst of answers costs a few tallies rather than one each.
	RESULTS_BATCH_MS: z.coerce.number().int().min(0).default(DEFAULT_RESULTS_BATCH_MS),
	// The time limit of each checker call, in milliseconds (ADR-012). The API
	// calls a checker only when an instructor saves a question of a checked
	// type (ADR-013).
	CHECKER_TIMEOUT_MS: positiveInt.default(5000),
	// Each checked plugin's checker is configured by its own
	// CHECKER_<envName>_* variables (ADR-015), read below from the installed
	// plugins rather than listed here. Each plugin names its variables and
	// their defaults in its options; the first-party plugins keep the names
	// they had before plugins existed, with defaults that reach the opt-in
	// test publishes on the host.
	// OpenID Connect. The defaults are the compose stack's Keycloak realm as
	// seen from the host; docker-compose.yml sets OIDC_DISCOVERY_URL to reach
	// it by its service name instead. See deploy/compose/.env.example.
	OIDC_ISSUER: z.url().default("http://localhost:8180/realms/engageed"),
	OIDC_DISCOVERY_URL: z.url().optional(),
	OIDC_CLIENT_ID: z.string().min(1).default("engageed"),
	OIDC_CLIENT_SECRET: z.string().min(1).optional(),
	OIDC_REDIRECT_URI: z.url().default("http://localhost:8080/api/auth/callback"),
	OIDC_SCOPES: z
		.string()
		.trim()
		.refine((value) => value.split(/\s+/).includes("openid"), "must include openid")
		.default("openid email profile"),
	// Lets the API talk to the identity provider over plain HTTP on a host
	// other than this machine's loopback. Only for a dev provider on a private
	// network, such as the compose stack's `idp` service.
	OIDC_ALLOW_INSECURE_HTTP: booleanFlag.default(false),
});

export type RateLimitConfig = {
	/** Sign-in starts (`GET /api/auth/login`) allowed per client IP in one window. */
	signInMaxPerIp: number;
	signInWindowSeconds: number;
	/** Joins (`POST /api/participants`) allowed per client IP in one window. */
	joinMaxPerIp: number;
	joinWindowSeconds: number;
	/** Answers (`PUT /api/participants/me/response`) allowed per participant in one window. */
	responseMaxPerParticipant: number;
	responseWindowSeconds: number;
	/** Previews (`POST /api/participants/me/preview`) allowed per participant in one window. */
	previewMaxPerParticipant: number;
	previewWindowSeconds: number;
};

export type OidcConfig = {
	/** The issuer identifier: the ID token's `iss` must equal it. */
	issuer: string;
	/**
	 * Where the API fetches the provider's metadata (a `.well-known` URL, or
	 * a base URL it is appended to). Defaults to the issuer; differs when the
	 * API reaches the provider by another host name than browsers do.
	 */
	discoveryUrl: string;
	clientId: string;
	/** Unset: a public client, protected by PKCE alone. */
	clientSecret: string | undefined;
	/** This API's `/api/auth/callback` as the browser reaches it. */
	redirectUri: string;
	/** Space-separated; always includes `openid`. */
	scopes: string;
	/**
	 * Whether requests to the provider may use plain HTTP. True only when the
	 * issuer or discovery URL is http: and `loadConfig` accepted that: an
	 * HTTPS issuer never gets an http: discovery URL, and an http: URL off this
	 * machine's loopback needs OIDC_ALLOW_INSECURE_HTTP=true.
	 */
	allowHttp: boolean;
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The OIDC_* variables whose URLs break the TLS rules in `OidcConfig.allowHttp`
 * (empty if none), and whether plain HTTP is then allowed.
 */
export function checkOidcTransport(
	issuer: string,
	discoveryUrl: string,
	allowInsecureHttp: boolean,
): { invalid: string[]; allowHttp: boolean } {
	const invalid: string[] = [];
	const issuerUrl = new URL(issuer);
	const discovery = new URL(discoveryUrl);
	const plain = (url: URL) => url.protocol === "http:";
	const acceptable = (url: URL) => !plain(url) || allowInsecureHttp || LOOPBACK_HOSTS.has(url.hostname);
	if (!acceptable(issuerUrl)) {
		invalid.push("OIDC_ISSUER");
	}
	if (plain(discovery) && (!plain(issuerUrl) || !acceptable(discovery))) {
		invalid.push("OIDC_DISCOVERY_URL");
	}
	return { invalid, allowHttp: invalid.length === 0 && (plain(issuerUrl) || plain(discovery)) };
}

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
	/** Signs students' participant tokens (ADR-008). */
	participantToken: { secret: string; ttlSeconds: number };
	/** The delay of each results job, in milliseconds (ADR-009). */
	resultsBatchMs: number;
	/** The time limit of each checker call, in milliseconds (ADR-012). */
	checkerTimeoutMs: number;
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
	/** The publishers' keys that may sign installed plugins (ADR-016). Empty, nothing can be installed. */
	pluginTrustedKeys: readonly TrustedKey[];
	oidc: OidcConfig;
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

/** The variables of the checker with this envName that are set, keyed by what follows its prefix. */
export function checkerVariablesOf(envName: string, variables: Readonly<Record<string, string | undefined>>): Record<string, string> {
	const prefix = `CHECKER_${envName}_`;
	const own: Record<string, string> = {};
	for (const [name, value] of Object.entries(variables)) {
		if (name.startsWith(prefix) && name.length > prefix.length && value !== undefined) {
			own[name.slice(prefix.length)] = value;
		}
	}
	return own;
}

/**
 * Each checked plugin's CHECKER_<envName>_* variables among `present`, by
 * its type, keyed by what follows the prefix, and the names of those its
 * options refuse. Only installed plugins' variables are read. The reading
 * is unambiguous because the registry, built first, refuses an envName that
 * would read one of the SDK's RESERVED_CHECKER_VARIABLES or share variables
 * with another plugin's, so no variable here belongs to core or to two
 * plugins; tests/spec/config.checker-names.spec.ts holds the two together.
 */
function readCheckerConfig(
	registry: QuestionRegistry<ServerQuestionPlugin>,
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
		const slice = checkerVariablesOf(checked.envName, present);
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
	// Before any plugin's variables are read, so a malformed plugin stops the
	// process here too, with the registry's PluginRegistryError naming it.
	const registry = createServerRegistry(plugins);
	// An empty variable counts as unset, so compose can pass through optional
	// settings with `${NAME:-}` without repeating the defaults here.
	const present = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ""));
	const parsed = envSchema.safeParse(present);
	const checkers = readCheckerConfig(registry, present);
	if (!parsed.success || checkers.invalid.length > 0) {
		// Name the variables only: their values may hold credentials.
		const issues = parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join("."));
		const names = [...new Set([...issues, ...checkers.invalid])];
		throw new Error(`Invalid environment variables: ${names.join(", ")}`);
	}
	const data = parsed.data;
	const discoveryUrl = data.OIDC_DISCOVERY_URL ?? data.OIDC_ISSUER;
	const transport = checkOidcTransport(data.OIDC_ISSUER, discoveryUrl, data.OIDC_ALLOW_INSECURE_HTTP);
	if (transport.invalid.length > 0) {
		throw new Error(`Invalid environment variables: ${transport.invalid.join(", ")} (plain HTTP not allowed)`);
	}
	if (data.COOKIE_SECURE && data.PARTICIPANT_TOKEN_SECRET === DEV_PARTICIPANT_TOKEN_SECRET) {
		throw new Error("Invalid environment variables: PARTICIPANT_TOKEN_SECRET (the dev default is refused with COOKIE_SECURE)");
	}
	return {
		port: data.PORT,
		databaseUrl: data.DATABASE_URL,
		redisUrl: data.REDIS_URL,
		trustProxy: data.TRUST_PROXY,
		cookieSecure: data.COOKIE_SECURE,
		sessionTtlSeconds: data.SESSION_TTL_SECONDS,
		sessionMaxAgeSeconds: data.SESSION_MAX_AGE_SECONDS,
		rateLimits: {
			signInMaxPerIp: data.SIGN_IN_MAX_PER_IP,
			signInWindowSeconds: data.SIGN_IN_WINDOW_SECONDS,
			joinMaxPerIp: data.JOIN_MAX_PER_IP,
			joinWindowSeconds: data.JOIN_WINDOW_SECONDS,
			responseMaxPerParticipant: data.RESPONSE_MAX_PER_PARTICIPANT,
			responseWindowSeconds: data.RESPONSE_WINDOW_SECONDS,
			previewMaxPerParticipant: data.PREVIEW_MAX_PER_PARTICIPANT,
			previewWindowSeconds: data.PREVIEW_WINDOW_SECONDS,
		},
		participantToken: {
			secret: data.PARTICIPANT_TOKEN_SECRET,
			ttlSeconds: data.PARTICIPANT_TOKEN_TTL_SECONDS,
		},
		resultsBatchMs: data.RESULTS_BATCH_MS,
		checkerTimeoutMs: data.CHECKER_TIMEOUT_MS,
		checkerConfigByType: checkers.checkerConfigByType,
		checkerVariables: readCheckerVariables(present),
		pluginTrustedKeys: parseTrustedKeys(present.PLUGIN_TRUSTED_KEYS ?? ""),
		oidc: {
			issuer: data.OIDC_ISSUER,
			discoveryUrl,
			clientId: data.OIDC_CLIENT_ID,
			clientSecret: data.OIDC_CLIENT_SECRET,
			redirectUri: data.OIDC_REDIRECT_URI,
			scopes: data.OIDC_SCOPES.split(/\s+/).join(" "),
			allowHttp: transport.allowHttp,
		},
	};
}
