import { createSign, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { OidcConfig } from "../../../src/config";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { createOpenIdClient, discoveryDocumentUrl } from "../../../src/services/oidc";

// The compose stack's shape: the API reaches the provider as idp:8080, while
// browsers (and so the `iss` claim) use localhost:8180.
const ISSUER = "http://localhost:8180/realms/engageed";
const BACKCHANNEL = "http://idp:8080/realms/engageed";

const CONFIG: OidcConfig = {
	issuer: ISSUER,
	discoveryUrl: BACKCHANNEL,
	clientId: "engageed",
	clientSecret: undefined,
	redirectUri: "http://localhost:8080/api/auth/callback",
	scopes: "openid email profile",
	allowHttp: true,
};

const METADATA = {
	issuer: ISSUER,
	authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`,
	token_endpoint: `${BACKCHANNEL}/protocol/openid-connect/token`,
	jwks_uri: `${BACKCHANNEL}/protocol/openid-connect/certs`,
	response_types_supported: ["code"],
	id_token_signing_alg_values_supported: ["RS256"],
	code_challenge_methods_supported: ["S256"],
};

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWKS = { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] };
/** A key the provider does not publish. */
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });

function idToken(claims: Record<string, unknown>, key = privateKey): string {
	const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	const now = Math.floor(Date.now() / 1000);
	const body = `${encode({ alg: "RS256", typ: "JWT", kid: "k1" })}.${encode({
		iss: ISSUER,
		aud: "engageed",
		sub: "ada-subject",
		iat: now,
		exp: now + 300,
		...claims,
	})}`;
	const signature = createSign("RSA-SHA256").update(body).sign(key).toString("base64url");
	return `${body}.${signature}`;
}

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

/** A provider behind a fake `fetch` that records every request. */
function provider(routes: Record<string, Handler>) {
	const requests: { url: URL; body: URLSearchParams }[] = [];
	const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const body = typeof init.body === "string" ? init.body : String(init.body ?? "");
		requests.push({ url, body: new URLSearchParams(body) });
		const handler = routes[`${url.origin}${url.pathname}`];
		if (!handler) {
			throw new TypeError("fetch failed");
		}
		return handler(url, init);
	}) as typeof fetch;
	return { fetch: fetchImpl, requests };
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const discovery = (metadata: object = METADATA): Record<string, Handler> => ({
	[`${BACKCHANNEL}/.well-known/openid-configuration`]: () => json(metadata),
	[METADATA.jwks_uri]: () => json(JWKS),
});

const tokenEndpoint = (claims: Record<string, unknown> | (() => Response)): Record<string, Handler> => ({
	[METADATA.token_endpoint]: () =>
		typeof claims === "function"
			? claims()
			: json({ access_token: "at", token_type: "Bearer", expires_in: 300, id_token: idToken(claims) }),
});

const CHECKS = { state: "the-state", nonce: "the-nonce", verifier: "v".repeat(43) };
const CALLBACK = new URLSearchParams({ code: "the-code", state: "the-state" });

describe("discoveryDocumentUrl", () => {
	it("appends the well-known path to an issuer-style URL, with or without a trailing slash", () => {
		expect(discoveryDocumentUrl(BACKCHANNEL).href).toBe(`${BACKCHANNEL}/.well-known/openid-configuration`);
		expect(discoveryDocumentUrl(`${BACKCHANNEL}/`).href).toBe(`${BACKCHANNEL}/.well-known/openid-configuration`);
	});

	it("leaves a well-known URL alone", () => {
		const url = "https://login.microsoftonline.com/t/v2.0/.well-known/openid-configuration";
		expect(discoveryDocumentUrl(url).href).toBe(url);
	});
});

describe("createOpenIdClient", () => {
	it("fetches nothing until it is first used", () => {
		const idp = provider(discovery());

		createOpenIdClient(CONFIG, { fetch: idp.fetch });

		expect(idp.requests).toEqual([]);
	});

	it("discovers through the backchannel URL and sends browsers to the issuer's authorization endpoint", async () => {
		const idp = provider(discovery());
		const oidc = createOpenIdClient(CONFIG, { fetch: idp.fetch });

		const url = await oidc.authorizationUrl({ state: "s", nonce: "n", codeChallenge: "c" });

		expect(idp.requests.map(({ url: requested }) => requested.href)).toEqual([
			`${BACKCHANNEL}/.well-known/openid-configuration`,
		]);
		expect(`${url.origin}${url.pathname}`).toBe(METADATA.authorization_endpoint);
		expect(Object.fromEntries(url.searchParams)).toEqual({
			client_id: "engageed",
			redirect_uri: CONFIG.redirectUri,
			response_type: "code",
			response_mode: "query",
			scope: "openid email profile",
			state: "s",
			nonce: "n",
			code_challenge: "c",
			code_challenge_method: "S256",
		});
	});

	it("caches the metadata after a successful discovery", async () => {
		const idp = provider(discovery());
		const oidc = createOpenIdClient(CONFIG, { fetch: idp.fetch });

		await oidc.authorizationUrl({ state: "s", nonce: "n", codeChallenge: "c" });
		await oidc.authorizationUrl({ state: "t", nonce: "n", codeChallenge: "c" });

		expect(idp.requests).toHaveLength(1);
	});

	it("refuses metadata whose issuer is not OIDC_ISSUER, and tries again next time", async () => {
		const idp = provider(discovery({ ...METADATA, issuer: "http://evil.example/realms/engageed" }));
		const oidc = createOpenIdClient(CONFIG, { fetch: idp.fetch });

		for (let attempt = 0; attempt < 2; attempt++) {
			const error = await oidc.authorizationUrl({ state: "s", nonce: "n", codeChallenge: "c" }).catch((e: unknown) => e);
			expect(error).toBeInstanceOf(Error);
			expect(error).not.toBeInstanceOf(DependencyUnavailableError);
			expect((error as Error).message).toMatch(/issuer is not OIDC_ISSUER/);
		}
		expect(idp.requests).toHaveLength(2);
	});

	it("refuses a discovery answer that is not metadata", async () => {
		const notFound = provider({ [`${BACKCHANNEL}/.well-known/openid-configuration`]: () => json({ error: "x" }, 404) });
		const html = provider({ [`${BACKCHANNEL}/.well-known/openid-configuration`]: () => new Response("<html>") });

		for (const idp of [notFound, html]) {
			const oidc = createOpenIdClient(CONFIG, { fetch: idp.fetch });
			await expect(oidc.authorizationUrl({ state: "s", nonce: "n", codeChallenge: "c" })).rejects.not.toBeInstanceOf(
				DependencyUnavailableError,
			);
		}
	});

	it.each([
		["refuses connections", provider({})],
		["answers 503", provider({ [`${BACKCHANNEL}/.well-known/openid-configuration`]: () => json({}, 503) })],
	])("is unavailable when the provider %s", async (_label, idp) => {
		const oidc = createOpenIdClient(CONFIG, { fetch: idp.fetch });

		const error = await oidc.authorizationUrl({ state: "s", nonce: "n", codeChallenge: "c" }).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(DependencyUnavailableError);
		expect((error as DependencyUnavailableError).dependency).toBe("idp");
	});

	it("refuses a plain-HTTP discovery URL when plain HTTP is not allowed, without fetching it", async () => {
		const idp = provider(discovery());
		const oidc = createOpenIdClient({ ...CONFIG, allowHttp: false }, { fetch: idp.fetch });

		await expect(oidc.authorizationUrl({ state: "s", nonce: "n", codeChallenge: "c" })).rejects.toThrow(/plain-HTTP/);
		expect(idp.requests).toEqual([]);
	});

	it("refuses plain-HTTP provider URLs for an HTTPS issuer", async () => {
		const secure = "https://idp.example.test/realms/engageed";
		const idp = provider({
			[`${secure}/.well-known/openid-configuration`]: () => json({ ...METADATA, issuer: secure }),
			...tokenEndpoint({ iss: secure, nonce: "the-nonce" }),
		});
		const oidc = createOpenIdClient({ ...CONFIG, issuer: secure, discoveryUrl: secure, allowHttp: false }, { fetch: idp.fetch });

		const error = await oidc.exchange(CALLBACK, CHECKS).catch((e: unknown) => e);

		expect((error as Error).message).toMatch(/only requests to HTTPS are allowed/);
		expect(idp.requests.some(({ url }) => url.href === METADATA.token_endpoint)).toBe(false);
	});

	describe("exchange", () => {
		it("redeems the code at the backchannel token endpoint with the verifier and returns the claims", async () => {
			const idp = provider({
				...discovery(),
				...tokenEndpoint({ nonce: "the-nonce", email: "ada@example.org", email_verified: true, name: "Ada" }),
			});
			const oidc = createOpenIdClient(CONFIG, { fetch: idp.fetch });

			const claims = await oidc.exchange(CALLBACK, CHECKS);

			expect(claims).toEqual({
				issuer: ISSUER,
				subject: "ada-subject",
				email: "ada@example.org",
				emailVerified: true,
				name: "Ada",
			});
			const token = idp.requests.find(({ url }) => url.href === METADATA.token_endpoint);
			expect(Object.fromEntries(token?.body ?? [])).toMatchObject({
				grant_type: "authorization_code",
				code: "the-code",
				code_verifier: CHECKS.verifier,
				redirect_uri: CONFIG.redirectUri,
				client_id: "engageed",
			});
			expect(token?.body.has("client_secret")).toBe(false);
		});

		it("authenticates with the client secret when one is set", async () => {
			const idp = provider({ ...discovery(), ...tokenEndpoint({ nonce: "the-nonce" }) });
			const oidc = createOpenIdClient({ ...CONFIG, clientSecret: "dev-secret" }, { fetch: idp.fetch });

			await oidc.exchange(CALLBACK, CHECKS);

			const token = idp.requests.find(({ url }) => url.href === METADATA.token_endpoint);
			expect(token?.body.get("client_secret")).toBe("dev-secret");
		});

		it.each<[string, Record<string, unknown>]>([
			["another nonce", { nonce: "other" }],
			["no nonce", {}],
			["another issuer", { nonce: "the-nonce", iss: BACKCHANNEL }],
			["another audience", { nonce: "the-nonce", aud: "someone-else" }],
			["an expired token", { nonce: "the-nonce", exp: Math.floor(Date.now() / 1000) - 3600 }],
		])("refuses an ID token with %s", async (_label, claims) => {
			const idp = provider({ ...discovery(), ...tokenEndpoint(claims) });
			const oidc = createOpenIdClient(CONFIG, { fetch: idp.fetch });

			const error = await oidc.exchange(CALLBACK, CHECKS).catch((e: unknown) => e);

			expect(error).toBeInstanceOf(Error);
			expect(error).not.toBeInstanceOf(DependencyUnavailableError);
		});

		it("verifies the ID token's signature against the provider's JWKS", async () => {
			const idp = provider({
				...discovery(),
				[METADATA.token_endpoint]: () =>
					json({
						access_token: "at",
						token_type: "Bearer",
						expires_in: 300,
						id_token: idToken({ nonce: "the-nonce" }, other.privateKey),
					}),
			});
			const oidc = createOpenIdClient(CONFIG, { fetch: idp.fetch });

			const error = await oidc.exchange(CALLBACK, CHECKS).catch((e: unknown) => e);

			expect(error).toBeInstanceOf(Error);
			expect(error).not.toBeInstanceOf(DependencyUnavailableError);
			expect(idp.requests.some(({ url }) => url.href === METADATA.jwks_uri)).toBe(true);
		});

		it("refuses a callback whose state does not match", async () => {
			const idp = provider({ ...discovery(), ...tokenEndpoint({ nonce: "the-nonce" }) });
			const oidc = createOpenIdClient(CONFIG, { fetch: idp.fetch });

			await expect(oidc.exchange(new URLSearchParams({ code: "c", state: "other" }), CHECKS)).rejects.toThrow();
			expect(idp.requests.some(({ url }) => url.href === METADATA.token_endpoint)).toBe(false);
		});

		it("refuses a code the provider rejects", async () => {
			const idp = provider({
				...discovery(),
				...tokenEndpoint(() => json({ error: "invalid_grant", error_description: "Code not valid" }, 400)),
			});
			const oidc = createOpenIdClient(CONFIG, { fetch: idp.fetch });

			const error = await oidc.exchange(CALLBACK, CHECKS).catch((e: unknown) => e);

			expect(error).toBeInstanceOf(Error);
			expect(error).not.toBeInstanceOf(DependencyUnavailableError);
		});

		it.each([
			["is unreachable", () => Promise.reject(new TypeError("fetch failed"))],
			["answers 502", () => json({}, 502)],
		])("is unavailable when the token endpoint %s", async (_label, answer) => {
			const idp = provider({ ...discovery(), [METADATA.token_endpoint]: answer as Handler });
			const oidc = createOpenIdClient(CONFIG, { fetch: idp.fetch });

			await expect(oidc.exchange(CALLBACK, CHECKS)).rejects.toBeInstanceOf(DependencyUnavailableError);
		});
	});
});
