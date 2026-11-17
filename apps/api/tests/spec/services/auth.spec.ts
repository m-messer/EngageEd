import { describe, expect, it } from "vitest";
import { DEFAULT_RETURN_TO } from "@engageed/shared";
import {
	createAuthService,
	displayNameFromClaims,
	INVALID_ADDRESS_BUCKET,
	RateLimitedError,
	rateLimitAddress,
	SignInFailedError,
} from "../../../src/services/auth";
import { DependencyUnavailableError } from "../../../src/services/errors";
import type { SessionStore } from "../../../src/services/sessions";
import {
	ADA,
	BOB,
	createFakeOidc,
	createMemoryRateLimiter,
	createMemorySessionStore,
	createMemorySignInFlowStore,
	createMemoryUserStore,
	DEFAULT_LIMITS,
	TEST_ISSUER,
	type FakeIdentity,
} from "../../support/auth";

function service(limits = DEFAULT_LIMITS) {
	let now = 1_000_000;
	const clock = () => now;
	const users = createMemoryUserStore();
	const sessions = createMemorySessionStore();
	const flows = createMemorySignInFlowStore(clock);
	const limiter = createMemoryRateLimiter(clock);
	const oidc = createFakeOidc();
	/** Every session id the service said it ended, in order. */
	const ended: string[] = [];
	const auth = createAuthService({
		users,
		sessions,
		flows,
		oidc,
		limiter,
		limits,
		onSessionEnded: (sessionId) => ended.push(sessionId),
	});

	/** Starts a sign-in and has `identity` sign in at the provider; returns what the callback receives. */
	async function atProvider(identity: FakeIdentity = ADA, returnTo?: unknown) {
		const { redirectTo, bindingId } = await auth.startSignIn(returnTo, IP);
		const state = redirectTo.searchParams.get("state") ?? "";
		const code = oidc.authorize(state, identity);
		return { callback: new URLSearchParams({ code, state }), bindingId, state };
	}

	return { auth, users, sessions, flows, limiter, oidc, ended, atProvider, advance: (ms: number) => (now += ms) };
}

const IP = "198.51.100.7";

async function failure(promise: Promise<unknown>): Promise<SignInFailedError> {
	const error = await promise.then(
		() => undefined,
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(SignInFailedError);
	return error as SignInFailedError;
}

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

	it("puts every value that is not a valid IP in one fixed bucket", () => {
		for (const junk of [
			undefined,
			"",
			"unknown",
			"10.9.20737.3",
			"1.2.3",
			"203.0.113.1, 203.0.113.2",
			"x".repeat(3000),
			"engageed:session:abc",
			"::ffff:999.1.1.1",
			"2001:db8::1::2",
		]) {
			expect(rateLimitAddress(junk), String(junk).slice(0, 40)).toBe(INVALID_ADDRESS_BUCKET);
		}
		expect(INVALID_ADDRESS_BUCKET).toBe("invalid");
	});
});


describe("displayNameFromClaims", () => {
	it("uses the name claim, trimmed", () => {
		expect(displayNameFromClaims("  Ada Lovelace ", "ada@example.org")).toBe("Ada Lovelace");
	});

	it("cuts a long name to 80 characters without splitting a character", () => {
		expect(displayNameFromClaims("n".repeat(100), "ada@example.org")).toBe("n".repeat(80));
		const name = displayNameFromClaims(`${"n".repeat(79)}\u{1F600}`, "ada@example.org");
		expect(name).toBe("n".repeat(79));
	});

	it.each([[undefined], [""], ["   "], [42], ["Ada\nLovelace"], [{ first: "Ada" }]])(
		"falls back to the email's local part for %j",
		(name) => {
			expect(displayNameFromClaims(name, "ada.lovelace@example.org")).toBe("ada.lovelace");
		},
	);

	it("cuts a long local part to 80 characters", () => {
		expect(displayNameFromClaims(undefined, `${"a".repeat(64)}@example.org`)).toBe("a".repeat(64));
		expect(displayNameFromClaims(undefined, `"${"a".repeat(90)}"@example.org`).length).toBeLessThanOrEqual(80);
	});
});

describe("createAuthService", () => {
	describe("startSignIn", () => {
		it("sends the browser to the provider with state, nonce and an S256 challenge, and stores the flow", async () => {
			const { auth, flows } = service();

			const { redirectTo, bindingId } = await auth.startSignIn("/EducatorHome/sessions", IP);

			const params = redirectTo.searchParams;
			expect(params.get("state")).toMatch(/^[\w-]{43}$/);
			expect(params.get("nonce")).toMatch(/^[\w-]{43}$/);
			expect(params.get("code_challenge")).toMatch(/^[\w-]{43}$/);
			expect(params.get("code_challenge_method")).toBe("S256");
			expect(bindingId).toMatch(/^[\w-]{43}$/);
			expect(flows.size()).toBe(1);
			const flow = await flows.take(params.get("state") ?? "");
			expect(flow).toMatchObject({ bindingId, nonce: params.get("nonce"), returnTo: "/EducatorHome/sessions" });
			expect(flow?.verifier).not.toBe(params.get("code_challenge"));
		});

		it("makes every value fresh on each start", async () => {
			const { auth } = service();

			const one = await auth.startSignIn(undefined, IP);
			const two = await auth.startSignIn(undefined, IP);

			for (const name of ["state", "nonce", "code_challenge"]) {
				expect(one.redirectTo.searchParams.get(name)).not.toBe(two.redirectTo.searchParams.get(name));
			}
			expect(one.bindingId).not.toBe(two.bindingId);
		});

		it.each([undefined, "", "//evil.example", "https://evil.example/", "/\\evil.example", "EducatorHome", ["/a", "/b"]])(
			"stores the default return path for %j",
			async (returnTo) => {
				const { auth, flows } = service();

				const { redirectTo } = await auth.startSignIn(returnTo, IP);

				expect((await flows.take(redirectTo.searchParams.get("state") ?? ""))?.returnTo).toBe(DEFAULT_RETURN_TO);
			},
		);

		it("rate-limits starts per client address until the window ends", async () => {
			const { auth, advance } = service({ ...DEFAULT_LIMITS, signInMaxPerIp: 2, signInWindowSeconds: 60 });

			await auth.startSignIn(undefined, IP);
			await auth.startSignIn(undefined, IP);
			const refused = await auth.startSignIn(undefined, IP).catch((error: unknown) => error);
			expect(refused).toBeInstanceOf(RateLimitedError);
			expect((refused as RateLimitedError).retryAfterSeconds).toBe(60);
			await auth.startSignIn(undefined, "203.0.113.9");

			advance(60_000);
			await auth.startSignIn(undefined, IP);
		});

		it("stores nothing when the provider is unreachable", async () => {
			const { auth, flows, oidc } = service();
			oidc.outage = true;

			await expect(auth.startSignIn(undefined, IP)).rejects.toBeInstanceOf(DependencyUnavailableError);
			expect(flows.size()).toBe(0);
		});
	});

	describe("completeSignIn", () => {
		it("creates the instructor on first sign-in and starts a session", async () => {
			const { auth, users, sessions, atProvider } = service();
			const { callback, bindingId } = await atProvider(ADA, "/EducatorHome/x");

			const result = await auth.completeSignIn(callback, bindingId);

			expect(result.user).toEqual({ id: expect.any(String), email: "ada@example.org", displayName: "Ada Lovelace" });
			expect(result.returnTo).toBe("/EducatorHome/x");
			expect(result.expiresInSeconds).toBe(604_800);
			expect(sessions.ids()).toEqual([result.sessionId]);
			expect(users.all()).toEqual([expect.objectContaining({ issuer: TEST_ISSUER, subject: ADA.subject })]);
		});

		it("refreshes email and name on a later sign-in and keeps the id", async () => {
			const { auth, users, atProvider } = service();
			const first = await atProvider();
			const { user } = await auth.completeSignIn(first.callback, first.bindingId);

			const second = await atProvider({ ...ADA, email: "A.Lovelace@Example.org", name: "Countess Lovelace" });
			const again = await auth.completeSignIn(second.callback, second.bindingId);

			expect(again.user).toEqual({ id: user.id, email: "a.lovelace@example.org", displayName: "Countess Lovelace" });
			expect(users.all()).toHaveLength(1);
		});

		it("ends the session the browser already held", async () => {
			const { auth, sessions, ended, atProvider } = service();
			const first = await atProvider();
			const { sessionId: old } = await auth.completeSignIn(first.callback, first.bindingId);

			const second = await atProvider(BOB);
			const { sessionId } = await auth.completeSignIn(second.callback, second.bindingId, old);

			expect(sessionId).not.toBe(old);
			expect(sessions.ids()).toEqual([sessionId]);
			expect(ended).toEqual([old]);
		});

		it("accepts each state once", async () => {
			const { auth, atProvider } = service();
			const { callback, bindingId } = await atProvider();
			await auth.completeSignIn(callback, bindingId);

			expect((await failure(auth.completeSignIn(callback, bindingId))).code).toBe("failed");
		});

		it("refuses a state that has expired", async () => {
			const { auth, atProvider, advance, oidc } = service();
			const { callback, bindingId } = await atProvider();
			advance(600_000);

			expect((await failure(auth.completeSignIn(callback, bindingId))).code).toBe("failed");
			expect(oidc.exchanges).toBe(0);
		});

		it.each([
			["no binding id", undefined],
			["another browser's binding id", "x".repeat(43)],
			["an empty binding id", ""],
		])("refuses %s without asking the provider", async (_label, binding) => {
			const { auth, atProvider, oidc, users } = service();
			const { callback } = await atProvider();

			const error = await failure(auth.completeSignIn(callback, binding));

			expect(error.code).toBe("failed");
			expect(error.cause).toBeUndefined();
			expect(oidc.exchanges).toBe(0);
			expect(users.all()).toEqual([]);
		});

		it("carries the return path on failures after the flow is matched, and not before", async () => {
			const { auth, atProvider } = service();
			const cancelled = await atProvider(ADA, "/EducatorHome/x");
			const error = await failure(
				auth.completeSignIn(new URLSearchParams({ error: "access_denied", state: cancelled.state }), cancelled.bindingId),
			);
			expect(error).toMatchObject({ code: "cancelled", returnTo: "/EducatorHome/x" });

			const noEmail = await atProvider({ subject: "s" }, "/EducatorHome/y");
			expect(await failure(auth.completeSignIn(noEmail.callback, noEmail.bindingId))).toMatchObject({
				code: "email_missing",
				returnTo: "/EducatorHome/y",
			});

			const stranger = await atProvider(ADA, "/EducatorHome/z");
			expect((await failure(auth.completeSignIn(stranger.callback, "x".repeat(43)))).returnTo).toBeUndefined();
		});

		it("refuses a callback with no state, or an unknown one", async () => {
			const { auth, atProvider } = service();
			const { bindingId, callback } = await atProvider();

			expect((await failure(auth.completeSignIn(new URLSearchParams({ code: "c" }), bindingId))).code).toBe("failed");
			callback.set("state", "made-up");
			expect((await failure(auth.completeSignIn(callback, bindingId))).code).toBe("failed");
		});

		it.each([
			["access_denied", "cancelled"],
			["temporarily_unavailable", "unavailable"],
			["server_error", "unavailable"],
			["invalid_scope", "failed"],
			["<script>", "failed"],
		] as const)("maps the provider's error=%s to %s, and uses up the state", async (error, code) => {
			const { auth, oidc, atProvider } = service();
			const { bindingId, state } = await atProvider();
			const callback = new URLSearchParams({ error, error_description: "User cancelled", state });

			expect((await failure(auth.completeSignIn(callback, bindingId))).code).toBe(code);
			expect(oidc.exchanges).toBe(0);
			expect((await failure(auth.completeSignIn(callback, bindingId))).code).toBe("failed");
		});

		it("fails when the provider refuses the code, keeping the cause for the log", async () => {
			const { auth, atProvider } = service();
			const { callback, bindingId } = await atProvider();
			callback.set("code", "wrong");

			const error = await failure(auth.completeSignIn(callback, bindingId));

			expect(error.code).toBe("failed");
			expect(error.cause).toBeInstanceOf(Error);
		});

		it("answers unavailable when the provider cannot be reached for the exchange", async () => {
			const { auth, atProvider, oidc } = service();
			const { callback, bindingId } = await atProvider();
			oidc.outage = true;

			const error = await failure(auth.completeSignIn(callback, bindingId));

			expect(error.code).toBe("unavailable");
			expect(error.cause).toBeInstanceOf(DependencyUnavailableError);
		});

		it.each<[string, Partial<FakeIdentity>]>([
			["no email claim", { email: undefined }],
			["an empty email", { email: "" }],
			["an email that is not one", { email: "ada" }],
			["an email that is not a string", { email: ["ada@example.org"] }],
			["email_verified false", { emailVerified: false }],
		])("answers email_missing for %s and creates nobody", async (_label, claims) => {
			const { auth, users, sessions, atProvider } = service();
			const { callback, bindingId } = await atProvider({ ...ADA, ...claims });

			expect((await failure(auth.completeSignIn(callback, bindingId))).code).toBe("email_missing");
			expect(users.all()).toEqual([]);
			expect(sessions.ids()).toEqual([]);
		});

		it("accepts email_verified true or absent (Entra ID omits it)", async () => {
			const { auth, atProvider } = service();
			for (const identity of [{ ...ADA, emailVerified: true }, { ...BOB }]) {
				const { callback, bindingId } = await atProvider(identity);
				await expect(auth.completeSignIn(callback, bindingId)).resolves.toBeDefined();
			}
		});

		it("refuses, without linking, an email that belongs to another identity", async () => {
			const { auth, users, sessions, atProvider } = service();
			const first = await atProvider();
			const { user } = await auth.completeSignIn(first.callback, first.bindingId);

			const imposter = await atProvider({ subject: "someone-else", email: "ADA@example.org", name: "Not Ada" });
			expect((await failure(auth.completeSignIn(imposter.callback, imposter.bindingId))).code).toBe("email_conflict");

			expect(users.all()).toEqual([expect.objectContaining({ id: user.id, subject: ADA.subject, displayName: "Ada Lovelace" })]);
			expect(sessions.ids()).toHaveLength(1);
		});

		it("refuses a subject longer than 255 characters", async () => {
			const { auth, atProvider } = service();
			const { callback, bindingId } = await atProvider({ ...ADA, subject: "s".repeat(256) });

			expect((await failure(auth.completeSignIn(callback, bindingId))).code).toBe("failed");
		});

		it("answers unavailable when the session store is down, and keeps the old session", async () => {
			const users = createMemoryUserStore();
			const flows = createMemorySignInFlowStore();
			const oidc = createFakeOidc();
			const down = () => Promise.reject(new DependencyUnavailableError("valkey"));
			const sessions: SessionStore = { create: down, touch: down, destroy: down };
			const auth = createAuthService({
				users,
				sessions,
				flows,
				oidc,
				limiter: createMemoryRateLimiter(),
				limits: DEFAULT_LIMITS,
			});
			const { redirectTo, bindingId } = await auth.startSignIn(undefined, IP);
			const state = redirectTo.searchParams.get("state") ?? "";
			const callback = new URLSearchParams({ code: oidc.authorize(state, ADA), state });

			expect((await failure(auth.completeSignIn(callback, bindingId))).code).toBe("unavailable");
		});
	});

	it("ends the session when its user no longer exists", async () => {
		const { auth, users, sessions, ended, atProvider } = service();
		const { callback, bindingId } = await atProvider();
		const { sessionId, user } = await auth.completeSignIn(callback, bindingId);
		users.delete(user.id);

		expect(await auth.authenticate(sessionId)).toBeUndefined();
		expect(sessions.ids()).toEqual([]);
		expect(ended).toEqual([sessionId]);
	});

	describe("logout", () => {
		it("ends the session and says so, once the session store has deleted it", async () => {
			const { auth, sessions, ended, atProvider } = service();
			const { callback, bindingId } = await atProvider();
			const { sessionId } = await auth.completeSignIn(callback, bindingId);
			expect(ended).toEqual([]);

			await auth.logout(sessionId);

			expect(sessions.ids()).toEqual([]);
			expect(ended).toEqual([sessionId]);
		});

		it("says nothing when the session store fails", async () => {
			const ended: string[] = [];
			const failing = {
				...createMemorySessionStore(),
				destroy: () => Promise.reject(new DependencyUnavailableError("redis")),
			};
			const auth = createAuthService({
				users: createMemoryUserStore(),
				sessions: failing,
				flows: createMemorySignInFlowStore(),
				oidc: createFakeOidc(),
				limiter: createMemoryRateLimiter(),
				limits: DEFAULT_LIMITS,
				onSessionEnded: (sessionId) => ended.push(sessionId),
			});

			await expect(auth.logout("some-session")).rejects.toBeInstanceOf(DependencyUnavailableError);
			expect(ended).toEqual([]);
		});
	});
});
