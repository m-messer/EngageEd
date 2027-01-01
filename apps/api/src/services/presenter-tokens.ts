import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/**
 * Presenter tokens (ADR-017): `pr1.<payload>.<signature>`, where the payload
 * is base64url JSON `{ r: presenterId, s: sessionId, e: expiry in Unix
 * seconds }` and the signature is base64url HMAC-SHA256 over `pr1.<payload>`
 * under a key derived from PARTICIPANT_TOKEN_SECRET, never the secret itself,
 * so a participant token can never verify as one, nor the reverse. A token
 * that verifies still names a `session_presenters` row that must be read.
 */

export type PresenterTokenOptions = {
	/** PARTICIPANT_TOKEN_SECRET, from which the signing key is derived. */
	secret: string;
	/** PARTICIPANT_TOKEN_TTL_SECONDS: a presenter token lives as long as a participant token. */
	ttlSeconds: number;
};

export type PresenterClaims = { presenterId: string; sessionId: string };

const VERSION = "pr1";

/** What the secret is keyed over to give this token its own key; changing it refuses every token issued. */
const KEY_LABEL = "engageed presenter token key v1";

const payloadSchema = z.object({ r: z.uuid(), s: z.uuid(), e: z.number().int() });

const nowInSeconds = () => Math.floor(Date.now() / 1000);

function signingKey(secret: string): Buffer {
	return createHmac("sha256", secret).update(KEY_LABEL).digest();
}

function signature(body: string, secret: string): Buffer {
	return createHmac("sha256", signingKey(secret)).update(`${VERSION}.${body}`).digest();
}

export function signPresenterToken(
	{ presenterId, sessionId }: PresenterClaims,
	{ secret, ttlSeconds }: PresenterTokenOptions,
	now: number = nowInSeconds(),
): string {
	const payload: z.infer<typeof payloadSchema> = { r: presenterId, s: sessionId, e: now + ttlSeconds };
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${VERSION}.${body}.${signature(body, secret).toString("base64url")}`;
}

/** The claims of a token signed with the key derived from `secret` that has not expired, else undefined. */
export function verifyPresenterToken(
	token: string,
	secret: string,
	now: number = nowInSeconds(),
): PresenterClaims | undefined {
	const parts = token.split(".");
	if (parts.length !== 3 || parts[0] !== VERSION) {
		return undefined;
	}
	const [, body, given] = parts;
	const expected = signature(body, secret);
	const actual = Buffer.from(given, "base64url");
	// Only canonical base64url decodes back to the same text.
	if (actual.length !== expected.length || actual.toString("base64url") !== given || !timingSafeEqual(actual, expected)) {
		return undefined;
	}
	let payload: unknown;
	try {
		payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
	} catch {
		return undefined;
	}
	const parsed = payloadSchema.safeParse(payload);
	if (!parsed.success || parsed.data.e <= now) {
		return undefined;
	}
	return { presenterId: parsed.data.r, sessionId: parsed.data.s };
}
