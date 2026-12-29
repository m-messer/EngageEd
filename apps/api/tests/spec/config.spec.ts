import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { mcqServerPlugin, PLUGINS } from "@engageed/plugins";
import { generateKeyPair } from "@engageed/plugin-archive";
import type { CheckerConfigByType, ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { SHORT_CHECKED_TYPE, shortCheckedPlugin } from "@engageed/plugin-sdk/testing";
import { type Config, ENV_FILE, loadConfig, withEnvFile } from "../../src/config";

/** PARTICIPANT_TOKEN_SECRET's default: fine for the compose stack and tests, refused with COOKIE_SECURE. */
const DEV_PARTICIPANT_TOKEN_SECRET = "dev-only-participant-token-secret-not-for-production";
/** As `openssl rand -base64 48` would make one. */
const REAL_SECRET = "q3V0YW5vdGhlci1yZWFsLXNlY3JldC1mb3ItdGVzdHMtb25seS0xMjM0NTY3OA==";

/**
 * The checked plugins' variables as loadConfig hands them over (F14, ADR-015,
 * criterion A1): for each checked plugin's type, its CHECKER_<envName>_*
 * variables that are set, keyed by what follows the prefix. Read through a
 * cast, so the spec compiles before Config declares it; a config without it
 * fails here.
 */
function checkerConfigOf(config: Config): CheckerConfigByType {
	const byType = (config as unknown as { checkerConfigByType?: CheckerConfigByType }).checkerConfigByType;
	if (byType === undefined) {
		throw new Error("loadConfig gave no checkerConfigByType");
	}
	return byType;
}

/** A first-party checked plugin's options, parsed by the plugin from the variables loadConfig handed it. */
function checkerOptions(config: Config, type: string): unknown {
	const checked = PLUGINS.find((plugin) => plugin.type === type)?.checked;
	if (checked === undefined) {
		throw new Error(`no installed plugin of type ${type} has a checker part`);
	}
	return checked.options.parse(checkerConfigOf(config)[type] ?? {});
}

describe("loadConfig", () => {
	it("defaults to the compose stack as seen from the host", () => {
		expect(loadConfig({})).toEqual({
			port: 3000,
			databaseUrl: "postgres://engageed:engageed@localhost:5432/engageed",
			redisUrl: "redis://localhost:6379",
			trustProxy: false,
			cookieSecure: false,
			sessionTtlSeconds: 604_800,
			sessionMaxAgeSeconds: 2_592_000,
			rateLimits: {
				signInMaxPerIp: 300,
				signInWindowSeconds: 900,
				joinMaxPerIp: 1000,
				joinWindowSeconds: 300,
				responseMaxPerParticipant: 30,
				responseWindowSeconds: 60,
				previewMaxPerParticipant: 120,
				previewWindowSeconds: 60,
			},
			participantToken: {
				secret: DEV_PARTICIPANT_TOKEN_SECRET,
				ttlSeconds: 43_200,
			},
			resultsBatchMs: 150,
			checkerTimeoutMs: 5000,
			// F14 (ADR-015): each checked plugin's CHECKER_<envName>_* variables, as set; none are.
			checkerConfigByType: { "io.github.m-messer.engageed.maths-expression": {}, "io.github.m-messer.engageed.stack": {} },
			// F15 (ADR-016): no publisher is trusted, so nothing can be installed.
			pluginTrustedKeys: [],
			// F15: no host is allowed in an installed plugin's checker settings.
			pluginCheckerHosts: [],
			// F15: every CHECKER_* variable that is set, for the plugins installed later; none is.
			checkerVariables: {},
			oidc: {
				issuer: "http://localhost:8180/realms/engageed",
				discoveryUrl: "http://localhost:8180/realms/engageed",
				clientId: "engageed",
				clientSecret: undefined,
				redirectUri: "http://localhost:8080/api/auth/callback",
				scopes: "openid email profile",
				allowHttp: true,
			},
		});
	});

	it("reads the auth settings from the environment", () => {
		const config = loadConfig({
			TRUST_PROXY: "1",
			COOKIE_SECURE: "true",
			// COOKIE_SECURE refuses the dev default (F7 rule 9).
			PARTICIPANT_TOKEN_SECRET: REAL_SECRET,
			SESSION_TTL_SECONDS: "3600",
			SESSION_MAX_AGE_SECONDS: "86400",
			SIGN_IN_MAX_PER_IP: "30",
			SIGN_IN_WINDOW_SECONDS: "600",
		});

		expect(config).toMatchObject({
			trustProxy: 1,
			cookieSecure: true,
			sessionTtlSeconds: 3600,
			sessionMaxAgeSeconds: 86_400,
			rateLimits: {
				signInMaxPerIp: 30,
				signInWindowSeconds: 600,
			},
		});
	});

	it("reads the OpenID Connect settings, with discovery defaulting to the issuer", () => {
		const entra = loadConfig({
			OIDC_ISSUER: "https://login.microsoftonline.com/tenant-id/v2.0",
			OIDC_CLIENT_ID: "app-id",
			OIDC_CLIENT_SECRET: "s3cret",
			OIDC_REDIRECT_URI: "https://engageed.example.ac.uk/api/auth/callback",
			OIDC_SCOPES: "  openid   email profile offline_access ",
		});

		expect(entra.oidc).toEqual({
			issuer: "https://login.microsoftonline.com/tenant-id/v2.0",
			discoveryUrl: "https://login.microsoftonline.com/tenant-id/v2.0",
			clientId: "app-id",
			clientSecret: "s3cret",
			redirectUri: "https://engageed.example.ac.uk/api/auth/callback",
			scopes: "openid email profile offline_access",
			allowHttp: false,
		});
		expect(
			loadConfig({ OIDC_DISCOVERY_URL: "http://idp:8080/realms/engageed", OIDC_ALLOW_INSECURE_HTTP: "true" }).oidc,
		).toMatchObject({
			issuer: "http://localhost:8180/realms/engageed",
			discoveryUrl: "http://idp:8080/realms/engageed",
		});
	});

	describe("plain HTTP to the identity provider", () => {
		const COMPOSE = {
			OIDC_ISSUER: "http://localhost:8180/realms/engageed",
			OIDC_DISCOVERY_URL: "http://idp:8080/realms/engageed",
		};

		it("refuses an http: discovery URL for an https: issuer, whatever OIDC_ALLOW_INSECURE_HTTP says", () => {
			for (const allow of ["false", "true"]) {
				expect(() =>
					loadConfig({
						OIDC_ISSUER: "https://login.example.ac.uk/realms/staff",
						OIDC_DISCOVERY_URL: "http://login.example.ac.uk/realms/staff",
						OIDC_ALLOW_INSECURE_HTTP: allow,
					}),
				).toThrow("Invalid environment variables: OIDC_DISCOVERY_URL");
			}
		});

		it("refuses an http: issuer off this machine's loopback unless OIDC_ALLOW_INSECURE_HTTP=true", () => {
			expect(() => loadConfig({ OIDC_ISSUER: "http://login.example.ac.uk/realms/staff" })).toThrow(
				"Invalid environment variables: OIDC_ISSUER",
			);
			expect(
				loadConfig({ OIDC_ISSUER: "http://login.example.ac.uk/realms/staff", OIDC_ALLOW_INSECURE_HTTP: "true" }).oidc
					.allowHttp,
			).toBe(true);
		});

		it("refuses an http: discovery URL off loopback (the compose idp) unless OIDC_ALLOW_INSECURE_HTTP=true", () => {
			expect(() => loadConfig(COMPOSE)).toThrow("Invalid environment variables: OIDC_DISCOVERY_URL");
			expect(loadConfig({ ...COMPOSE, OIDC_ALLOW_INSECURE_HTTP: "true" }).oidc).toMatchObject({
				issuer: COMPOSE.OIDC_ISSUER,
				discoveryUrl: COMPOSE.OIDC_DISCOVERY_URL,
				allowHttp: true,
			});
		});

		it.each(["http://localhost:8180/r", "http://127.0.0.1:8180/r", "http://[::1]:8180/r"])(
			"allows a loopback http: issuer %s without the flag",
			(issuer) => {
				expect(loadConfig({ OIDC_ISSUER: issuer }).oidc.allowHttp).toBe(true);
			},
		);

		it("keeps plain HTTP off for an https: provider even with the flag", () => {
			expect(
				loadConfig({ OIDC_ISSUER: "https://login.example.ac.uk/r", OIDC_ALLOW_INSECURE_HTTP: "true" }).oidc.allowHttp,
			).toBe(false);
		});
	});

	it("refuses scopes without openid and an issuer that is not a URL", () => {
		expect(() => loadConfig({ OIDC_SCOPES: "email profile" })).toThrow("Invalid environment variables: OIDC_SCOPES");
		expect(() => loadConfig({ OIDC_ISSUER: "engageed" })).toThrow("Invalid environment variables: OIDC_ISSUER");
	});

	it("names OIDC_CLIENT_SECRET without repeating it", () => {
		const attempt = () => loadConfig({ OIDC_CLIENT_SECRET: "hunter2", OIDC_ISSUER: "nope" });

		expect(attempt).toThrow("Invalid environment variables: OIDC_ISSUER");
		expect(attempt).not.toThrow(/hunter2/);
	});

	it("treats an empty variable as unset", () => {
		expect(loadConfig({ COOKIE_SECURE: "", SIGN_IN_MAX_PER_IP: "", OIDC_CLIENT_SECRET: "" })).toMatchObject({
			cookieSecure: false,
			rateLimits: { signInMaxPerIp: 300 },
			oidc: { clientSecret: undefined },
		});
	});

	it("reads COOKIE_SECURE strictly, so 'false' is false", () => {
		expect(loadConfig({ COOKIE_SECURE: "false" }).cookieSecure).toBe(false);
		expect(loadConfig({ COOKIE_SECURE: "0" }).cookieSecure).toBe(false);
		expect(loadConfig({ COOKIE_SECURE: "1", PARTICIPANT_TOKEN_SECRET: REAL_SECRET }).cookieSecure).toBe(true);
		expect(() => loadConfig({ COOKIE_SECURE: "yes" })).toThrow("Invalid environment variables: COOKIE_SECURE");
	});

	it("reads TRUST_PROXY as off, a hop count or a list of addresses", () => {
		expect(loadConfig({ TRUST_PROXY: "false" }).trustProxy).toBe(false);
		expect(loadConfig({ TRUST_PROXY: "0" }).trustProxy).toBe(false);
		expect(loadConfig({ TRUST_PROXY: "2" }).trustProxy).toBe(2);
		expect(loadConfig({ TRUST_PROXY: "loopback, 10.0.0.0/8" }).trustProxy).toBe("loopback, 10.0.0.0/8");
	});

	it("refuses TRUST_PROXY=true, which would let any client choose its address", () => {
		expect(() => loadConfig({ TRUST_PROXY: "true" })).toThrow("Invalid environment variables: TRUST_PROXY");
	});

	it("refuses a rate limit of zero", () => {
		expect(() => loadConfig({ SIGN_IN_MAX_PER_IP: "0" })).toThrow(
			"Invalid environment variables: SIGN_IN_MAX_PER_IP",
		);
	});

	it("reads the values from the environment", () => {
		const config = loadConfig({
			PORT: "4000",
			DATABASE_URL: "postgres://app:pw@postgres:5432/app",
			REDIS_URL: "redis://valkey:6379",
		});

		expect(config).toMatchObject({
			port: 4000,
			databaseUrl: "postgres://app:pw@postgres:5432/app",
			redisUrl: "redis://valkey:6379",
		});
	});

	it("rejects a port that is not a number", () => {
		expect(() => loadConfig({ PORT: "http" })).toThrow("Invalid environment variables: PORT");
	});

	it("names the bad variable without repeating its value", () => {
		const attempt = () => loadConfig({ DATABASE_URL: "not a url with hunter2 in it" });

		expect(attempt).toThrow("Invalid environment variables: DATABASE_URL");
		expect(attempt).not.toThrow(/hunter2/);
	});

	describe("participant tokens and joins (F7)", () => {
		it("reads the participant token and join limit settings from the environment", () => {
			const config = loadConfig({
				PARTICIPANT_TOKEN_SECRET: REAL_SECRET,
				PARTICIPANT_TOKEN_TTL_SECONDS: "3600",
				JOIN_MAX_PER_IP: "50",
				JOIN_WINDOW_SECONDS: "60",
			});

			expect(config).toMatchObject({
				participantToken: { secret: REAL_SECRET, ttlSeconds: 3600 },
				rateLimits: { joinMaxPerIp: 50, joinWindowSeconds: 60 },
			});
		});

		it("refuses a PARTICIPANT_TOKEN_SECRET shorter than 32 characters, without repeating it", () => {
			const short = "s3cret-but-only-31-characters!!";
			expect(short).toHaveLength(31);
			const attempt = () => loadConfig({ PARTICIPANT_TOKEN_SECRET: short });

			expect(attempt).toThrow("Invalid environment variables: PARTICIPANT_TOKEN_SECRET");
			expect(attempt).not.toThrow(/s3cret/);
		});

		it("accepts a secret of exactly 32 characters", () => {
			const secret = "x".repeat(32);

			expect(loadConfig({ PARTICIPANT_TOKEN_SECRET: secret })).toMatchObject({ participantToken: { secret } });
		});

		it("refuses the dev default secret when COOKIE_SECURE=true, given or by default", () => {
			for (const env of [
				{ COOKIE_SECURE: "true" },
				{ COOKIE_SECURE: "1" },
				{ COOKIE_SECURE: "true", PARTICIPANT_TOKEN_SECRET: DEV_PARTICIPANT_TOKEN_SECRET },
				{ COOKIE_SECURE: "true", PARTICIPANT_TOKEN_SECRET: "" },
			]) {
				expect(() => loadConfig(env), JSON.stringify(env)).toThrow(/PARTICIPANT_TOKEN_SECRET/);
			}
		});

		it("accepts a real secret with COOKIE_SECURE=true, and the default without it", () => {
			expect(loadConfig({ COOKIE_SECURE: "true", PARTICIPANT_TOKEN_SECRET: REAL_SECRET })).toMatchObject({
				cookieSecure: true,
				participantToken: { secret: REAL_SECRET },
			});
			expect(loadConfig({ COOKIE_SECURE: "false" })).toMatchObject({
				participantToken: { secret: DEV_PARTICIPANT_TOKEN_SECRET },
			});
		});

		it("refuses a token lifetime or join limit of zero", () => {
			expect(() => loadConfig({ PARTICIPANT_TOKEN_TTL_SECONDS: "0" })).toThrow(
				"Invalid environment variables: PARTICIPANT_TOKEN_TTL_SECONDS",
			);
			expect(() => loadConfig({ JOIN_MAX_PER_IP: "0" })).toThrow("Invalid environment variables: JOIN_MAX_PER_IP");
			expect(() => loadConfig({ JOIN_WINDOW_SECONDS: "0" })).toThrow("Invalid environment variables: JOIN_WINDOW_SECONDS");
		});
	});

	describe("checkers (F12)", () => {
		// The API checks accepted answers through the checker facade when an
		// instructor saves a maths question (ADR-012, ADR-013), with the same
		// variables, defaults and rules as the worker. Since F14 (ADR-015,
		// criterion A1) the variables are each checked plugin's own: loadConfig
		// hands a plugin the CHECKER_<envName>_* variables that are set, keyed
		// by what follows the prefix, and the plugin's options fill in the
		// defaults. The variables' names, defaults and refusals are today's.
		it("defaults to a 5 second limit per call and the maths expression checker's test publish on the host", () => {
			const config = loadConfig({});

			expect(config.checkerTimeoutMs).toBe(5000);
			expect(checkerOptions(config, "io.github.m-messer.engageed.maths-expression")).toMatchObject({
				URL: "http://localhost:8090",
				TRANSPORT: "lambda-emulator",
			});
		});

		it("reads CHECKER_TIMEOUT_MS, CHECKER_MATHS_EXPRESSION_URL and CHECKER_MATHS_EXPRESSION_TRANSPORT from the environment", () => {
			const config = loadConfig({
				CHECKER_TIMEOUT_MS: "2500",
				CHECKER_MATHS_EXPRESSION_URL: "http://checker-maths-expression:8080",
				CHECKER_MATHS_EXPRESSION_TRANSPORT: "http",
			});

			expect(config.checkerTimeoutMs).toBe(2500);
			expect(checkerConfigOf(config)["io.github.m-messer.engageed.maths-expression"]).toEqual({
				URL: "http://checker-maths-expression:8080",
				TRANSPORT: "http",
			});
			expect(checkerOptions(config, "io.github.m-messer.engageed.maths-expression")).toMatchObject({
				URL: "http://checker-maths-expression:8080",
				TRANSPORT: "http",
			});
		});

		it.each(["0", "-1", "1.5", "5s"])("refuses CHECKER_TIMEOUT_MS=%s", (value) => {
			expect(() => loadConfig({ CHECKER_TIMEOUT_MS: value })).toThrow("Invalid environment variables: CHECKER_TIMEOUT_MS");
		});

		it.each(["lambda", "HTTP", "https"])("refuses CHECKER_MATHS_EXPRESSION_TRANSPORT=%j", (value) => {
			expect(() => loadConfig({ CHECKER_MATHS_EXPRESSION_TRANSPORT: value })).toThrow(
				"Invalid environment variables: CHECKER_MATHS_EXPRESSION_TRANSPORT",
			);
		});

		it("refuses a CHECKER_MATHS_EXPRESSION_URL that is not a URL", () => {
			expect(() => loadConfig({ CHECKER_MATHS_EXPRESSION_URL: "checker" })).toThrow(
				"Invalid environment variables: CHECKER_MATHS_EXPRESSION_URL",
			);
		});

		it("defaults the STACK checker to its test publish on the host, as the worker does (slice 10)", () => {
			expect(checkerOptions(loadConfig({}), "io.github.m-messer.engageed.stack")).toMatchObject({ URL: "http://localhost:8091" });
		});

		it("reads CHECKER_STACK_URL from the environment", () => {
			const config = loadConfig({ CHECKER_STACK_URL: "http://checker-stack:80" });

			expect(checkerConfigOf(config)["io.github.m-messer.engageed.stack"]).toEqual({ URL: "http://checker-stack:80" });
			expect(checkerOptions(config, "io.github.m-messer.engageed.stack")).toMatchObject({ URL: "http://checker-stack:80" });
		});

		// F13 "parse preview" (ADR-014): the preview route's maths expression
		// checker is a pool of its own, reached with its own URL and transport.
		it("defaults the maths expression preview checker to its test publish on the host, through the Lambda emulator", () => {
			expect(checkerOptions(loadConfig({}), "io.github.m-messer.engageed.maths-expression")).toMatchObject({
				PREVIEW_URL: "http://localhost:8092",
				PREVIEW_TRANSPORT: "lambda-emulator",
			});
		});

		it("reads CHECKER_MATHS_EXPRESSION_PREVIEW_URL and CHECKER_MATHS_EXPRESSION_PREVIEW_TRANSPORT, apart from the evaluation pool's", () => {
			const config = loadConfig({
				CHECKER_MATHS_EXPRESSION_URL: "http://checker-maths-expression-proxy:8080",
				CHECKER_MATHS_EXPRESSION_PREVIEW_URL: "http://checker-maths-expression-preview-proxy:8080",
				CHECKER_MATHS_EXPRESSION_PREVIEW_TRANSPORT: "http",
			});

			expect(checkerOptions(config, "io.github.m-messer.engageed.maths-expression")).toEqual({
				URL: "http://checker-maths-expression-proxy:8080",
				TRANSPORT: "lambda-emulator",
				PREVIEW_URL: "http://checker-maths-expression-preview-proxy:8080",
				PREVIEW_TRANSPORT: "http",
			});
		});

		it("refuses a CHECKER_MATHS_EXPRESSION_PREVIEW_URL that is not a URL", () => {
			expect(() => loadConfig({ CHECKER_MATHS_EXPRESSION_PREVIEW_URL: "preview" })).toThrow(
				"Invalid environment variables: CHECKER_MATHS_EXPRESSION_PREVIEW_URL",
			);
		});

		it.each(["lambda", "HTTP", "https"])("refuses CHECKER_MATHS_EXPRESSION_PREVIEW_TRANSPORT=%j", (value) => {
			expect(() => loadConfig({ CHECKER_MATHS_EXPRESSION_PREVIEW_TRANSPORT: value })).toThrow(
				"Invalid environment variables: CHECKER_MATHS_EXPRESSION_PREVIEW_TRANSPORT",
			);
		});

		it("refuses a CHECKER_STACK_URL that is not a URL", () => {
			expect(() => loadConfig({ CHECKER_STACK_URL: "checker-stack" })).toThrow("Invalid environment variables: CHECKER_STACK_URL");
		});
	});

	// F14 (ADR-015, criterion A1): the variables come from the installed
	// plugins, so a plugin core has never heard of is configured the same way.
	// loadConfig takes the plugin list as its second argument, PLUGINS when
	// left out.
	describe("checked plugins' variables (F14)", () => {
		const loadWith = loadConfig as (env: NodeJS.ProcessEnv, plugins: readonly ServerQuestionPlugin[]) => Config;

		it("gives every installed checked plugin of PLUGINS a slice, and a plugin without a checker none", () => {
			expect(Object.keys(checkerConfigOf(loadConfig({}))).sort()).toEqual(["io.github.m-messer.engageed.maths-expression", "io.github.m-messer.engageed.stack"]);
		});

		it("hands a plugin core has never heard of its own CHECKER_<envName>_* variables, keyed by what follows the prefix", () => {
			const config = loadWith(
				{ CHECKER_SHORT_URL: "http://checker-short:9000", CHECKER_SHORT_POOL: "big", CHECKER_STACK_URL: "http://checker-stack:80" },
				[mcqServerPlugin, shortCheckedPlugin],
			);

			expect(checkerConfigOf(config)).toEqual({
				[SHORT_CHECKED_TYPE]: { URL: "http://checker-short:9000", POOL: "big" },
			});
		});

		it("refuses a variable the plugin's options refuse, naming only the variable", () => {
			expect(() => loadWith({ CHECKER_SHORT_URL: "short-checker" }, [mcqServerPlugin, shortCheckedPlugin])).toThrow(
				"Invalid environment variables: CHECKER_SHORT_URL",
			);
			expect(() => loadWith({ CHECKER_SHORT_URL: "short-checker" }, [mcqServerPlugin, shortCheckedPlugin])).not.toThrow(
				/short-checker/,
			);
		});

		it("does not read the variables of a plugin that is not installed", () => {
			const config = loadWith({ CHECKER_MATHS_EXPRESSION_URL: "checker" }, [mcqServerPlugin, shortCheckedPlugin]);

			expect(checkerConfigOf(config)).toEqual({ [SHORT_CHECKED_TYPE]: {} });
		});

		it("leaves CHECKER_TIMEOUT_MS to core: it is no plugin's", () => {
			const config = loadWith({ CHECKER_TIMEOUT_MS: "2500" }, [mcqServerPlugin, shortCheckedPlugin]);

			expect(config.checkerTimeoutMs).toBe(2500);
			expect(checkerConfigOf(config)).toEqual({ [SHORT_CHECKED_TYPE]: {} });
		});
	});

	describe("answers and results (F8)", () => {
		it("reads the per-participant answer limit and the results batching delay from the environment", () => {
			const config = loadConfig({
				RESPONSE_MAX_PER_PARTICIPANT: "5",
				RESPONSE_WINDOW_SECONDS: "10",
				RESULTS_BATCH_MS: "300",
			});

			expect(config).toMatchObject({
				rateLimits: { responseMaxPerParticipant: 5, responseWindowSeconds: 10 },
				resultsBatchMs: 300,
			});
		});

		it("refuses an answer limit or window of zero", () => {
			expect(() => loadConfig({ RESPONSE_MAX_PER_PARTICIPANT: "0" })).toThrow(
				"Invalid environment variables: RESPONSE_MAX_PER_PARTICIPANT",
			);
			expect(() => loadConfig({ RESPONSE_WINDOW_SECONDS: "0" })).toThrow(
				"Invalid environment variables: RESPONSE_WINDOW_SECONDS",
			);
			expect(() => loadConfig({ RESULTS_BATCH_MS: "soon" })).toThrow("Invalid environment variables: RESULTS_BATCH_MS");
		});
	});
	describe("answer previews (F13)", () => {
		// ADR-014: each participant may ask for 120 previews in 60 seconds, a
		// ceiling well above a student typing and well below a script.
		it("defaults to 120 previews per participant per 60 seconds", () => {
			expect(loadConfig({}).rateLimits).toMatchObject({ previewMaxPerParticipant: 120, previewWindowSeconds: 60 });
		});

		it("reads PREVIEW_MAX_PER_PARTICIPANT and PREVIEW_WINDOW_SECONDS from the environment", () => {
			const config = loadConfig({ PREVIEW_MAX_PER_PARTICIPANT: "5", PREVIEW_WINDOW_SECONDS: "10" });

			expect(config.rateLimits).toMatchObject({ previewMaxPerParticipant: 5, previewWindowSeconds: 10 });
		});

		it.each(["PREVIEW_MAX_PER_PARTICIPANT", "PREVIEW_WINDOW_SECONDS"])("refuses %s of zero, a fraction or text", (name) => {
			for (const value of ["0", "-1", "1.5", "many"]) {
				expect(() => loadConfig({ [name]: value }), `${name}=${value}`).toThrow(`Invalid environment variables: ${name}`);
			}
		});
	});
});

// F15, slice store (ADR-016): the publishers' keys that may sign installed plugins.
describe("PLUGIN_TRUSTED_KEYS", () => {
	const first = generateKeyPair();
	const second = generateKeyPair();

	/** Checks that the value is refused, repeating none of it, and gives the message. */
	function refusalOf(value: string): string {
		const thrown = (() => {
			try {
				loadConfig({ PLUGIN_TRUSTED_KEYS: value });
			} catch (error) {
				return error;
			}
			return undefined;
		})();
		expect(thrown).toBeInstanceOf(Error);
		const { message } = thrown as Error;
		expect(message).toContain("PLUGIN_TRUSTED_KEYS");
		// An operator who swaps two fields puts a key where an id goes, so no field is repeated.
		for (const field of value.split(",").flatMap((entry) => entry.split(":"))) {
			if (field.trim().length > 3) {
				expect(message).not.toContain(field.trim());
			}
		}
		return message;
	}

	it("lists each key as its id, the plugin id prefix it signs for and its public key, as keygen prints it", () => {
		const { pluginTrustedKeys } = loadConfig({
			PLUGIN_TRUSTED_KEYS: `kcl-2026:uk.ac.kcl:${first.publicKey},example-2026:org.example.rating:${second.publicKey}`,
		});

		expect(pluginTrustedKeys).toEqual([
			{ keyId: "kcl-2026", idPrefix: "uk.ac.kcl", publicKey: first.publicKey },
			{ keyId: "example-2026", idPrefix: "org.example.rating", publicKey: second.publicKey },
		]);
	});

	it("allows spaces around an entry", () => {
		const { pluginTrustedKeys } = loadConfig({
			PLUGIN_TRUSTED_KEYS: ` kcl-2026:uk.ac.kcl:${first.publicKey} , example-2026:org.example:${second.publicKey} `,
		});

		expect(pluginTrustedKeys.map(({ keyId }) => keyId)).toEqual(["kcl-2026", "example-2026"]);
		expect(pluginTrustedKeys.map(({ publicKey }) => publicKey)).toEqual([first.publicKey, second.publicKey]);
	});

	it("reads the same from a .env file, where the value needs no quotes", () => {
		const file = join(mkdtempSync(join(tmpdir(), "engageed-env-")), ".env");
		writeFileSync(file, `PLUGIN_TRUSTED_KEYS=kcl-2026:uk.ac.kcl:${first.publicKey},example-2026:org.example:${second.publicKey}\n`);

		const { pluginTrustedKeys } = loadConfig(withEnvFile({}, file));

		expect(pluginTrustedKeys.map(({ publicKey }) => publicKey)).toEqual([first.publicKey, second.publicKey]);
	});

	it("trusts nobody when it is unset or empty, as compose passes it", () => {
		expect(loadConfig({}).pluginTrustedKeys).toEqual([]);
		expect(loadConfig({ PLUGIN_TRUSTED_KEYS: "" }).pluginTrustedKeys).toEqual([]);
	});

	it.each([
		["too few fields", () => `oxbridge-2026:${first.publicKey}`],
		["too many fields", () => `oxbridge-2026:org.oxbridge.maths:${first.publicKey}:surplus`],
		["no key id", () => `:org.oxbridge.maths:${first.publicKey}`],
		["no key", () => "oxbridge-2026:org.oxbridge.maths:"],
		["nothing between two commas", () => `,oxbridge-2026:org.oxbridge.maths:${first.publicKey}`],
	])("refuses an entry with %s, by its place in the list", (_what, value) => {
		expect(refusalOf(value())).toContain("entry 1");
	});

	it("counts to the entry at fault", () => {
		expect(refusalOf(`oxbridge-2026:org.oxbridge.maths:${first.publicKey},example-2026`)).toContain("entry 2");
	});

	it("refuses an empty prefix, which would let a key sign for every plugin", () => {
		const message = refusalOf(`oxbridge-2026::${first.publicKey}`);

		expect(message).toContain("entry 1");
		expect(message).toContain("prefix");
	});

	// Such a prefix covers no plugin, so without a refusal the operator would only see every archive turned away.
	it.each(["org.oxbridge.maths.", ".org.oxbridge.maths", "org..oxbridge", "ORG.oxbridge.maths", "org.oxbridge.maths.*"])("refuses the prefix %s, which no plugin's id can start with", (prefix) => {
		expect(refusalOf(`oxbridge-2026:${prefix}:${first.publicKey}`)).toContain("prefix");
	});

	it.each([
		["a private key", () => first.privateKey],
		["a public key of another kind", () => generateKeyPairSync("x25519").publicKey.export({ format: "der", type: "spki" }).toString("base64")],
		["an RSA key", () => generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ format: "der", type: "spki" }).toString("base64")],
		["half a key", () => first.publicKey.slice(0, 20)],
		["text that is not base64", () => "not-a-key!"],
		["a key with more after it", () => `${first.publicKey}and more`],
	])("refuses %s in place of an Ed25519 public key", (_what, key) => {
		const message = refusalOf(`example-2026:org.example.ours:${second.publicKey},oxbridge-2026:org.oxbridge.maths:${key()}`);

		expect(message).toContain("entry 2");
		expect(message).toContain("Ed25519");
	});

	it("refuses a key id listed twice, even for the same key", () => {
		for (const key of [first.publicKey, second.publicKey]) {
			const message = refusalOf(`oxbridge-2026:org.oxbridge.maths:${first.publicKey},example-2026:org.example.ours:${second.publicKey},oxbridge-2026:org.oxbridge.physics:${key}`);

			expect(message).toContain("entry 3");
			expect(message).toContain("twice");
		}
	});
});

// F15, slice checker-settings (ADR-016): the hosts an installed plugin's
// checker settings may name in a URL.
describe("PLUGIN_CHECKER_HOSTS", () => {
	/** Checks that the value is refused, naming the setting and repeating none of its entries, and gives the message. */
	function refusalOf(value: string): string {
		const thrown = (() => {
			try {
				loadConfig({ PLUGIN_CHECKER_HOSTS: value });
			} catch (error) {
				return error;
			}
			return undefined;
		})();
		expect(thrown).toBeInstanceOf(Error);
		const { message } = thrown as Error;
		expect(message).toContain("Invalid environment variables: PLUGIN_CHECKER_HOSTS");
		for (const entry of value.split(",")) {
			if (entry.trim().length > 3) {
				expect(message).not.toContain(entry.trim());
			}
		}
		return message;
	}

	it("lists the host names and addresses, separated by commas, in lower case", () => {
		expect(loadConfig({ PLUGIN_CHECKER_HOSTS: "checker.example.org,10.0.0.5,Grader.Example.Org" }).pluginCheckerHosts).toEqual([
			"checker.example.org",
			"10.0.0.5",
			"grader.example.org",
		]);
	});

	it("allows spaces around an entry", () => {
		expect(loadConfig({ PLUGIN_CHECKER_HOSTS: " checker.example.org , 10.0.0.5 " }).pluginCheckerHosts).toEqual([
			"checker.example.org",
			"10.0.0.5",
		]);
	});

	it("reads the same from a .env file", () => {
		const file = join(mkdtempSync(join(tmpdir(), "engageed-env-")), ".env");
		writeFileSync(file, "PLUGIN_CHECKER_HOSTS=checker.example.org,10.0.0.5\n");

		expect(loadConfig(withEnvFile({}, file)).pluginCheckerHosts).toEqual(["checker.example.org", "10.0.0.5"]);
	});

	it("allows no host when it is unset or empty, as compose passes it", () => {
		expect(loadConfig({}).pluginCheckerHosts).toEqual([]);
		expect(loadConfig({ PLUGIN_CHECKER_HOSTS: "" }).pluginCheckerHosts).toEqual([]);
	});

	it.each([
		["a URL", "http://checker.example.org"],
		["a port", "checker.example.org:9000"],
		["a path", "checker.example.org/check"],
		["a wildcard", "*.example.org"],
		["a space inside it", "checker example.org"],
		["user information", "admin@checker.example.org"],
	])("refuses an entry with %s, by its place in the list", (_what, entry) => {
		expect(refusalOf(entry)).toContain("entry 1");
	});

	it("refuses nothing between two commas", () => {
		expect(refusalOf("checker.example.org,,grader.example.org")).toContain("entry 2");
	});

	it("counts to the entry at fault", () => {
		expect(refusalOf("checker.example.org,grader.example.org,https://other.example.org")).toContain("entry 3");
	});

	it("refuses a host listed twice, in any case", () => {
		const message = refusalOf("checker.example.org,grader.example.org,Checker.Example.Org");

		expect(message).toContain("entry 3");
		expect(message).toContain("twice");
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
