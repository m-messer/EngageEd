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
				loginMaxFailures: 5,
				loginMaxFailuresPerIp: 300,
				loginWindowSeconds: 900,
				registerMaxPerIp: 100,
				registerWindowSeconds: 3600,
			},
		});
	});

	it("reads the auth settings from the environment", () => {
		const config = loadConfig({
			TRUST_PROXY: "1",
			COOKIE_SECURE: "true",
			SESSION_TTL_SECONDS: "3600",
			SESSION_MAX_AGE_SECONDS: "86400",
			LOGIN_MAX_FAILURES: "3",
			LOGIN_MAX_FAILURES_PER_IP: "30",
			LOGIN_WINDOW_SECONDS: "600",
			REGISTER_MAX_PER_IP: "4",
			REGISTER_WINDOW_SECONDS: "120",
		});

		expect(config).toMatchObject({
			trustProxy: 1,
			cookieSecure: true,
			sessionTtlSeconds: 3600,
			sessionMaxAgeSeconds: 86_400,
			rateLimits: {
				loginMaxFailures: 3,
				loginMaxFailuresPerIp: 30,
				loginWindowSeconds: 600,
				registerMaxPerIp: 4,
				registerWindowSeconds: 120,
			},
		});
	});

	it("treats an empty variable as unset", () => {
		expect(loadConfig({ COOKIE_SECURE: "", LOGIN_MAX_FAILURES: "" })).toMatchObject({
			cookieSecure: false,
			rateLimits: { loginMaxFailures: 5 },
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
		expect(() => loadConfig({ LOGIN_MAX_FAILURES: "0" })).toThrow(
			"Invalid environment variables: LOGIN_MAX_FAILURES",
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
