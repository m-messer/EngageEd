import { describe, expect, it } from "vitest";
import {
	joinPath,
	joinSessionRequestSchema,
	participantSessionResponseSchema,
	studentWatchAckSchema,
} from "../../src/participants.js";

const SESSION_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const PARTICIPANT_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

describe("joinSessionRequestSchema", () => {
	it("normalises the join code and trims the name", () => {
		expect(joinSessionRequestSchema.parse({ joinCode: " abc234 ", displayName: "  Sam " })).toEqual({
			joinCode: "ABC234",
			displayName: "Sam",
		});
	});

	it("refuses a blank name, a malformed code and extra keys", () => {
		expect(joinSessionRequestSchema.safeParse({ joinCode: "ABC234", displayName: " " }).success).toBe(false);
		expect(joinSessionRequestSchema.safeParse({ joinCode: "ABC10O", displayName: "Sam" }).success).toBe(false);
		expect(
			joinSessionRequestSchema.safeParse({ joinCode: "ABC234", displayName: "Sam", sessionId: SESSION_ID }).success,
		).toBe(false);
	});
});

describe("participantSessionResponseSchema", () => {
	it("carries the participant and what a student may see of the session", () => {
		const body = {
			participant: { id: PARTICIPANT_ID, displayName: "Sam" },
			session: {
				sessionId: SESSION_ID,
				status: "live",
				currentQuestionId: null,
				updatedAt: "2026-11-19T10:00:00.000Z",
				joinCode: "ABC234",
				collectionTitle: "Week 3",
			},
		};
		expect(participantSessionResponseSchema.parse(body)).toEqual(body);
	});
});

describe("studentWatchAckSchema", () => {
	it("is a state or an error", () => {
		expect(studentWatchAckSchema.safeParse({ ok: false, error: "You have not joined this session." }).success).toBe(true);
		expect(studentWatchAckSchema.safeParse({ ok: true }).success).toBe(false);
	});
});

describe("joinPath", () => {
	it("is the page a join link or QR code opens", () => {
		expect(joinPath("ABC234")).toBe("/join/ABC234");
	});
});
