import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/**
 * Participant tokens (ADR-008): `v1.<payload>.<signature>`, where the payload
 * is base64url JSON `{ p: participantId, s: sessionId, e: expiry in Unix
 * seconds }` and the signature is base64url HMAC-SHA256 over `v1.<payload>`.
 * A token that verifies still names a participant that must be looked up.
 */

export type ParticipantTokenOptions = {
	/** PARTICIPANT_TOKEN_SECRET: at least 32 characters, shared by every replica. */
	secret: string;
	/** PARTICIPANT_TOKEN_TTL_SECONDS. */
	ttlSeconds: number;
};

export type ParticipantClaims = { participantId: string; sessionId: string };

const VERSION = "v1";

const payloadSchema = z.object({ p: z.uuid(), s: z.uuid(), e: z.number().int() });

const nowInSeconds = () => Math.floor(Date.now() / 1000);

function signature(body: string, secret: string): Buffer {
	return createHmac("sha256", secret).update(`${VERSION}.${body}`).digest();
}

export function signParticipantToken(
	{ participantId, sessionId }: ParticipantClaims,
	{ secret, ttlSeconds }: ParticipantTokenOptions,
	now: number = nowInSeconds(),
): string {
	const payload: z.infer<typeof payloadSchema> = { p: participantId, s: sessionId, e: now + ttlSeconds };
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${VERSION}.${body}.${signature(body, secret).toString("base64url")}`;
}

/** The claims of a token signed with `secret` that has not expired, else undefined. */
export function verifyParticipantToken(
	token: string,
	secret: string,
	now: number = nowInSeconds(),
): ParticipantClaims | undefined {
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
	return { participantId: parsed.data.p, sessionId: parsed.data.s };
}
