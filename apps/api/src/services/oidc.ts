import * as client from "openid-client";
import type { OidcConfig } from "../config";
import { DependencyUnavailableError } from "./errors";

/** What the API keeps from a validated ID token. */
export type IdentityClaims = {
	/** The token's `iss`, already checked against the configured issuer. */
	issuer: string;
	subject: string;
	/** As the provider sent them: the auth service validates these. */
	email?: unknown;
	emailVerified?: unknown;
	name?: unknown;
};

export type AuthorizationParameters = {
	state: string;
	nonce: string;
	/** S256 challenge of the PKCE verifier. */
	codeChallenge: string;
};

export type ExchangeChecks = {
	state: string;
	nonce: string;
	/** The PKCE verifier the challenge was made from. */
	verifier: string;
};

/**
 * The OpenID Connect relying party. Implementations throw
 * `DependencyUnavailableError` when the provider cannot be reached (or
 * answers 5xx), and any other error when it refuses the exchange or the ID
 * token does not validate.
 */
export type OidcClient = {
	/** The provider's authorization endpoint with these parameters (code flow, response_mode=query). */
	authorizationUrl(parameters: AuthorizationParameters): Promise<URL>;
	/**
	 * Exchanges the code in `callback` (the query the provider sent to the
	 * redirect URI) for tokens and returns the ID token's claims, after
	 * checking state, PKCE, issuer, audience, nonce and expiry.
	 */
	exchange(callback: URLSearchParams, checks: ExchangeChecks): Promise<IdentityClaims>;
};

/** How long a request to the provider may take. */
export const OIDC_TIMEOUT_SECONDS = 10;

/** The `.well-known/openid-configuration` URL for a discovery setting: used as is if it already is one. */
export function discoveryDocumentUrl(discoveryUrl: string): URL {
	if (discoveryUrl.includes("/.well-known/")) {
		return new URL(discoveryUrl);
	}
	const url = new URL(discoveryUrl);
	url.pathname = `${url.pathname.replace(/\/$/, "")}/.well-known/openid-configuration`;
	return url;
}

/** The provider is not answering, or answered 5xx. */
function unavailable(cause: unknown): DependencyUnavailableError {
	return new DependencyUnavailableError("idp", cause);
}

/**
 * `fetch` for every request to the provider: a failed connection, a timeout
 * or a 5xx becomes `DependencyUnavailableError`. openid-client wraps what
 * this throws, so `exchange` digs it back out of the `cause` chain.
 */
function fetchFromProvider(fetchImpl: typeof fetch): client.CustomFetch {
	return async (url, options) => {
		let response: Response;
		try {
			response = await fetchImpl(url, options as RequestInit);
		} catch (error) {
			throw unavailable(error);
		}
		if (response.status >= 500) {
			throw unavailable(new Error(`identity provider answered ${response.status}`));
		}
		return response;
	};
}

function findUnavailable(error: unknown): DependencyUnavailableError | undefined {
	let current = error;
	for (let depth = 0; depth < 5 && typeof current === "object" && current !== null; depth++) {
		if (current instanceof DependencyUnavailableError) {
			return current;
		}
		current = (current as { cause?: unknown }).cause;
	}
	return undefined;
}

export type OpenIdClientOptions = {
	/** Tests pass their own. */
	fetch?: typeof fetch;
};

/**
 * An `OidcClient` on openid-client. Nothing is fetched until the first
 * sign-in; the provider's metadata is then cached for the life of the
 * process. A failed discovery is not cached, so the next sign-in retries.
 *
 * The metadata is fetched from `config.discoveryUrl` and its `issuer` must
 * equal `config.issuer`. The two differ when the API reaches the provider by
 * another name than browsers do (the compose stack: http://idp:8080 versus
 * http://localhost:8180); openid-client's own discovery would refuse that,
 * so this fetches the document itself. ID tokens are still checked against
 * `config.issuer`.
 *
 * Plain-HTTP provider URLs are allowed only when `config.allowHttp` says so
 * (see `loadConfig`). ID token signatures are verified against the
 * provider's JWKS as well, although the token arrives straight from the
 * token endpoint: defence in depth should that channel ever be weaker than
 * intended (plain HTTP on a dev network, a misbehaving proxy).
 */
export function createOpenIdClient(config: OidcConfig, { fetch: fetchImpl = fetch }: OpenIdClientOptions = {}): OidcClient {
	const providerFetch = fetchFromProvider(fetchImpl);
	let configuration: Promise<client.Configuration> | undefined;

	async function discover(): Promise<client.Configuration> {
		const url = discoveryDocumentUrl(config.discoveryUrl);
		if (url.protocol === "http:" && !config.allowHttp) {
			throw new Error("oidc: plain-HTTP discovery URL not allowed");
		}
		const response = await providerFetch(url.href, {
			method: "GET",
			body: undefined,
			headers: { accept: "application/json" },
			redirect: "manual",
			signal: AbortSignal.timeout(OIDC_TIMEOUT_SECONDS * 1000),
		});
		if (response.status !== 200) {
			throw new Error(`oidc: discovery answered ${response.status}`);
		}
		const metadata = (await response.json().catch(() => undefined)) as client.ServerMetadata | undefined;
		if (typeof metadata !== "object" || metadata === null || typeof metadata.authorization_endpoint !== "string") {
			throw new Error("oidc: discovery document is not provider metadata");
		}
		if (metadata.issuer !== config.issuer) {
			throw new Error("oidc: discovery document's issuer is not OIDC_ISSUER");
		}
		const result = new client.Configuration(
			metadata,
			config.clientId,
			{ redirect_uris: [config.redirectUri], response_types: ["code"] },
			config.clientSecret === undefined ? client.None() : client.ClientSecretPost(config.clientSecret),
		);
		result[client.customFetch] = providerFetch;
		result.timeout = OIDC_TIMEOUT_SECONDS;
		client.enableNonRepudiationChecks(result);
		if (config.allowHttp) {
			client.allowInsecureRequests(result);
		}
		return result;
	}

	function configured(): Promise<client.Configuration> {
		configuration ??= discover().catch((error: unknown) => {
			configuration = undefined;
			throw findUnavailable(error) ?? error;
		});
		return configuration;
	}

	return {
		async authorizationUrl({ state, nonce, codeChallenge }) {
			return client.buildAuthorizationUrl(await configured(), {
				redirect_uri: config.redirectUri,
				response_type: "code",
				response_mode: "query",
				scope: config.scopes,
				state,
				nonce,
				code_challenge: codeChallenge,
				code_challenge_method: "S256",
			});
		},

		async exchange(callback, { state, nonce, verifier }) {
			const configuration = await configured();
			// The registered redirect URI, not the URL this request arrived on:
			// behind the web proxy that is http://api:3000/...
			const callbackUrl = new URL(config.redirectUri);
			callbackUrl.search = callback.toString();
			try {
				const tokens = await client.authorizationCodeGrant(configuration, callbackUrl, {
					expectedState: state,
					expectedNonce: nonce,
					pkceCodeVerifier: verifier,
					idTokenExpected: true,
				});
				const claims = tokens.claims();
				if (!claims) {
					throw new Error("oidc: no ID token");
				}
				return {
					issuer: claims.iss,
					subject: claims.sub,
					email: claims.email,
					emailVerified: claims.email_verified,
					name: claims.name,
				};
			} catch (error) {
				throw findUnavailable(error) ?? error;
			}
		},
	};
}
