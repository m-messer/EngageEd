import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signParticipantToken, verifyParticipantToken } from "../../../src/services/participant-tokens";
import { loadPresenterTokenSeams, presenterSeamProblems } from "../../support/presenters";

// F18 slice presenter-pairing (ADR-017): the presenter token is built as the
// participant token is and kept apart from it. `pr1.<payload>.<signature>`,
// the payload base64url JSON `{ r: presenterId, s: sessionId, e: expiry }`,
// the signature HMAC-SHA256 over `pr1.<payload>` under a key derived from
// PARTICIPANT_TOKEN_SECRET, never the secret itself.
const { signPresenterToken, verifyPresenterToken } = await loadPresenterTokenSeams();

const SECRET = "unit-test-participant-token-secret-0123456789";
const NOW = 1_800_000_000;
const options = { secret: SECRET, ttlSeconds: 60 };

const claims = () => ({ presenterId: randomUUID(), sessionId: randomUUID() });

const encode = (payload: object) => Buffer.from(JSON.stringify(payload)).toString("base64url");
const hmac = (key: string, text: string) => createHmac("sha256", key).update(text).digest("base64url");

describe("presenter token seams", () => {
	it("load from src/services/presenter-tokens", () => {
		expect(presenterSeamProblems()).toEqual([]);
	});
});

describe("signPresenterToken", () => {
	it("makes pr1.<payload>.<signature> with {r, s, e} expiring after the TTL, signed with a derived key rather than the secret", () => {
		const { presenterId, sessionId } = claims();

		const token = signPresenterToken({ presenterId, sessionId }, options, NOW);

		const parts = token.split(".");
		expect(parts).toHaveLength(3);
		const [prefix, body, signature] = parts;
		expect(prefix).toBe("pr1");
		expect(JSON.parse(Buffer.from(body, "base64url").toString("utf8"))).toEqual({ r: presenterId, s: sessionId, e: NOW + 60 });
		expect(Buffer.from(signature, "base64url")).toHaveLength(32);
		expect(signature).not.toBe(hmac(SECRET, `pr1.${body}`));
		expect(signature).not.toBe(hmac(SECRET, `v1.${body}`));
	});
});

describe("verifyPresenterToken", () => {
	it("returns the presenter and session of a token it signed, until it expires", () => {
		const signed = claims();
		const token = signPresenterToken(signed, options, NOW);

		expect(verifyPresenterToken(token, SECRET, NOW + 59)).toEqual(signed);
		expect(verifyPresenterToken(token, SECRET, NOW + 60)).toBeUndefined();
		expect(verifyPresenterToken(token, SECRET, NOW + 3600)).toBeUndefined();
	});

	it("refuses a token signed with another secret", () => {
		const token = signPresenterToken(claims(), { ...options, secret: `${SECRET}-other` }, NOW);

		expect(verifyPresenterToken(token, SECRET, NOW)).toBeUndefined();
	});

	it("refuses a tampered payload or signature", () => {
		const [, body, signature] = signPresenterToken(claims(), options, NOW).split(".");
		const [, otherBody, otherSignature] = signPresenterToken(claims(), options, NOW).split(".");
		const decoded = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { r: string; s: string; e: number };
		const otherSession = encode({ ...decoded, s: randomUUID() });
		const longer = encode({ ...decoded, e: NOW + 86_400 });
		const flipped = `${signature.slice(0, 5)}${signature[5] === "A" ? "B" : "A"}${signature.slice(6)}`;

		expect(verifyPresenterToken(`pr1.${otherBody}.${signature}`, SECRET, NOW)).toBeUndefined();
		expect(verifyPresenterToken(`pr1.${otherSession}.${signature}`, SECRET, NOW)).toBeUndefined();
		expect(verifyPresenterToken(`pr1.${longer}.${signature}`, SECRET, NOW)).toBeUndefined();
		expect(verifyPresenterToken(`pr1.${body}.${flipped}`, SECRET, NOW)).toBeUndefined();
		expect(verifyPresenterToken(`pr1.${otherBody}.${otherSignature.slice(0, -1)}`, SECRET, NOW)).toBeUndefined();
		expect(verifyPresenterToken(`pr1.${body}.`, SECRET, NOW)).toBeUndefined();
	});

	it("refuses a participant token, as it is and with its prefix or key changed", () => {
		const participant = signParticipantToken({ participantId: randomUUID(), sessionId: randomUUID() }, options, NOW);
		const [, participantBody, participantSignature] = participant.split(".");
		const presenterShaped = encode({ r: randomUUID(), s: randomUUID(), e: NOW + 60 });

		expect(verifyPresenterToken(participant, SECRET, NOW)).toBeUndefined();
		expect(verifyPresenterToken(`pr1.${participantBody}.${participantSignature}`, SECRET, NOW)).toBeUndefined();
		// The right prefix and payload, signed with the secret itself as a participant token is.
		expect(verifyPresenterToken(`pr1.${presenterShaped}.${hmac(SECRET, `pr1.${presenterShaped}`)}`, SECRET, NOW)).toBeUndefined();
		expect(verifyPresenterToken(`pr1.${presenterShaped}.${hmac(SECRET, `v1.${presenterShaped}`)}`, SECRET, NOW)).toBeUndefined();
	});

	it.each([
		["empty", ""],
		["no dots", "garbage"],
		["two parts", "pr1.abc"],
		["four parts", "pr1.a.b.c"],
		["empty parts", "pr1.."],
		["not base64url", "pr1.%%%%.****"],
		["another prefix", "pr2.abc.def"],
		["the prefix in another case", "PR1.abc.def"],
		["very long", `pr1.${"a".repeat(100_000)}.${"b".repeat(100_000)}`],
	])("refuses garbage without throwing (%s)", (_, token) => {
		expect(() => verifyPresenterToken(token, SECRET, NOW)).not.toThrow();
		expect(verifyPresenterToken(token, SECRET, NOW)).toBeUndefined();
	});
});

describe("verifyParticipantToken", () => {
	it("refuses a presenter token, as it is and with its prefix changed", () => {
		const presenter = signPresenterToken(claims(), options, NOW);
		const [, body, signature] = presenter.split(".");

		expect(verifyParticipantToken(presenter, SECRET, NOW)).toBeUndefined();
		expect(verifyParticipantToken(`v1.${body}.${signature}`, SECRET, NOW)).toBeUndefined();
	});
});
