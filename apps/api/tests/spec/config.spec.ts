import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config";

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
			},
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
		expect(loadConfig({ COOKIE_SECURE: "1" }).cookieSecure).toBe(true);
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
});
