import { describe, expect, it } from "vitest";
import {
	createAuthService,
	EmailTakenError,
	InvalidCredentialsError,
	RateLimitedError,
	rateLimitAddress,
} from "../../../src/services/auth";
import {
	createMemoryRateLimiter,
	createMemorySessionStore,
	createMemoryUserStore,
	DEFAULT_LIMITS,
	fastPasswords,
} from "../../support/auth";

function service(limits = DEFAULT_LIMITS) {
	let now = 1_000_000;
	const users = createMemoryUserStore();
	const sessions = createMemorySessionStore();
	const limiter = createMemoryRateLimiter(() => now);
	const auth = createAuthService({ users, sessions, limiter, passwords: fastPasswords(), limits });
	return { auth, users, sessions, limiter, advance: (ms: number) => (now += ms) };
}

const ADA = { email: "ada@example.org", displayName: "Ada", password: "Correct-h0rse" };
const IP = "198.51.100.7";

describe("rateLimitAddress", () => {
	it("keeps an IPv4 address", () => {
		expect(rateLimitAddress("198.51.100.7")).toBe("198.51.100.7");
	});

	it("unwraps an IPv4-mapped IPv6 address", () => {
		expect(rateLimitAddress("::ffff:198.51.100.7")).toBe("198.51.100.7");
	});

	it("counts IPv6 addresses by their /64", () => {
		expect(rateLimitAddress("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
		expect(rateLimitAddress("2001:db8:1:2::99")).toBe("2001:db8:1:2::/64");
		expect(rateLimitAddress("2001:0db8:0001:0002:ffff::1")).toBe("2001:db8:1:2::/64");
		expect(rateLimitAddress("2001:db8::1")).toBe("2001:db8:0:0::/64");
		expect(rateLimitAddress("::1")).toBe("0:0:0:0::/64");
		expect(rateLimitAddress("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
	});

	it("has a fallback when there is no address", () => {
		expect(rateLimitAddress(undefined)).toBe("unknown");
		expect(rateLimitAddress("")).toBe("unknown");
	});
});

describe("createAuthService", () => {
	it("registers without starting a session", async () => {
		const { auth, sessions } = service();

		const user = await auth.register(ADA, IP);

		expect(user).toEqual({ id: expect.any(String), email: ADA.email, displayName: "Ada" });
		expect(sessions.ids()).toEqual([]);
	});

	it("passes on EmailTakenError for a duplicate", async () => {
		const { auth } = service();
		await auth.register(ADA, IP);

		await expect(auth.register(ADA, IP)).rejects.toBeInstanceOf(EmailTakenError);
	});

	it("signs in and returns the user without the hash", async () => {
		const { auth } = service();
		await auth.register(ADA, IP);

		const { user, sessionId } = await auth.login(ADA, IP);

		expect(Object.keys(user).sort()).toEqual(["displayName", "email", "id"]);
		expect(await auth.authenticate(sessionId)).toEqual(user);
	});

	it("rejects bad credentials with InvalidCredentialsError", async () => {
		const { auth } = service();
		await auth.register(ADA, IP);

		await expect(auth.login({ ...ADA, password: "nope" }, IP)).rejects.toBeInstanceOf(InvalidCredentialsError);
		await expect(auth.login({ ...ADA, email: "x@example.org" }, IP)).rejects.toBeInstanceOf(
			InvalidCredentialsError,
		);
	});

	it("rate-limits until the window ends, then lets the user in", async () => {
		const { auth, advance } = service();
		await auth.register(ADA, IP);
		for (let attempt = 0; attempt < 5; attempt++) {
			await expect(auth.login({ ...ADA, password: "nope" }, IP)).rejects.toBeInstanceOf(InvalidCredentialsError);
		}

		advance(60_000);
		const blocked = await auth.login(ADA, IP).catch((error: unknown) => error);
		expect(blocked).toBeInstanceOf(RateLimitedError);
		expect((blocked as RateLimitedError).retryAfterSeconds).toBe(840);

		advance(840_000);
		await expect(auth.login(ADA, IP)).resolves.toMatchObject({ user: { email: ADA.email } });
	});

	it("takes a successful sign-in back off the per-IP count", async () => {
		const { auth, limiter } = service();
		await auth.register(ADA, IP);
		await expect(auth.login({ ...ADA, password: "nope" }, IP)).rejects.toThrow();

		await auth.login(ADA, IP);

		const ipKey = limiter.keys().find((key) => key.includes(":login:ip:"));
		expect(ipKey && limiter.count(ipKey)).toBe(1);
		expect(limiter.keys().some((key) => key.includes(":login:account:"))).toBe(false);
	});

	it("keeps neither the email nor the IP in clear in the per-account counter key", async () => {
		const { auth, limiter } = service();

		await expect(auth.login(ADA, IP)).rejects.toThrow();

		const account = limiter.keys().find((key) => key.includes(":login:account:"));
		expect(account).toMatch(/^engageed:ratelimit:login:account:[0-9a-f]{64}$/);
	});

	it("ends the session when its user no longer exists", async () => {
		const { auth, users, sessions } = service();
		const user = await auth.register(ADA, IP);
		const { sessionId } = await auth.login(ADA, IP);
		users.delete(user.id);

		expect(await auth.authenticate(sessionId)).toBeUndefined();
		expect(sessions.ids()).toEqual([]);
	});
});
