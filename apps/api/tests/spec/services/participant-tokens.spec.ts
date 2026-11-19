import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signParticipantToken, verifyParticipantToken } from "../../../src/services/participant-tokens";

const SECRET = "unit-test-participant-token-secret-0123456789";
const NOW = 1_800_000_000;

const claims = () => ({ participantId: randomUUID(), sessionId: randomUUID() });

function tokenAround(raw: string, secret = SECRET): string {
	const body = Buffer.from(raw).toString("base64url");
	return `v1.${body}.${createHmac("sha256", secret).update(`v1.${body}`).digest("base64url")}`;
}

describe("signParticipantToken", () => {
	it("makes v1.<payload>.<HMAC-SHA256 of v1.<payload>> with {p, s, e} expiring after the TTL", () => {
		const { participantId, sessionId } = claims();

		const token = signParticipantToken({ participantId, sessionId }, { secret: SECRET, ttlSeconds: 60 }, NOW);

		const [version, body, signature] = token.split(".");
		expect(version).toBe("v1");
		expect(signature).toBe(createHmac("sha256", SECRET).update(`v1.${body}`).digest("base64url"));
		expect(JSON.parse(Buffer.from(body, "base64url").toString("utf8"))).toEqual({
			p: participantId,
			s: sessionId,
			e: NOW + 60,
		});
	});
});

describe("verifyParticipantToken", () => {
	const options = { secret: SECRET, ttlSeconds: 60 };

	it("returns the participant and session of a token it signed, until it expires", () => {
		const signed = claims();
		const token = signParticipantToken(signed, options, NOW);

		expect(verifyParticipantToken(token, SECRET, NOW + 59)).toEqual(signed);
		expect(verifyParticipantToken(token, SECRET, NOW + 60)).toBeUndefined();
	});

	it("refuses a token signed with another secret", () => {
		const token = signParticipantToken(claims(), { ...options, secret: `${SECRET}-other` }, NOW);

		expect(verifyParticipantToken(token, SECRET, NOW)).toBeUndefined();
	});

	it("refuses a payload swapped under another token's signature, or a cut signature", () => {
		const [, , signature] = signParticipantToken(claims(), options, NOW).split(".");
		const [, otherBody, otherSignature] = signParticipantToken(claims(), options, NOW).split(".");

		expect(verifyParticipantToken(`v1.${otherBody}.${signature}`, SECRET, NOW)).toBeUndefined();
		expect(verifyParticipantToken(`v1.${otherBody}.${otherSignature.slice(0, -1)}`, SECRET, NOW)).toBeUndefined();
	});

	it.each([
		["empty", ""],
		["no dots", "garbage"],
		["two parts", "v1.abc"],
		["four parts", `${tokenAround("{}")}.x`],
		["another version", tokenAround("{}").replace(/^v1/, "v2")],
	])("refuses a token that is not v1.<payload>.<signature> (%s)", (_, token) => {
		expect(verifyParticipantToken(token, SECRET, NOW)).toBeUndefined();
	});

	it.each([
		["not JSON", "nope"],
		["not an object", JSON.stringify([randomUUID(), randomUUID()])],
		["null", "null"],
		["a participant that is not a UUID", JSON.stringify({ p: "1 or 1=1", s: randomUUID(), e: NOW + 60 })],
		["a session that is not a UUID", JSON.stringify({ p: randomUUID(), s: 7, e: NOW + 60 })],
		["no expiry", JSON.stringify({ p: randomUUID(), s: randomUUID() })],
		["an expiry that is not a number", JSON.stringify({ p: randomUUID(), s: randomUUID(), e: String(NOW + 60) })],
	])("refuses a correctly signed payload that is %s", (_, raw) => {
		expect(verifyParticipantToken(tokenAround(raw), SECRET, NOW)).toBeUndefined();
	});
});
