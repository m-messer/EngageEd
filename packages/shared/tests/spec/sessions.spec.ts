import { describe, expect, it } from "vitest";
import { questionResultsResponseSchema, sessionInstructorRoom, sessionPinsResponseSchema, sessionRoom } from "../../src/sessions.js";

const SESSION_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const QUESTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

describe("session rooms", () => {
	it("names the shared and the instructor room by the lower-case id", () => {
		expect(sessionRoom(SESSION_ID.toUpperCase())).toBe(`session:${SESSION_ID}`);
		expect(sessionInstructorRoom(SESSION_ID.toUpperCase())).toBe(`session:${SESSION_ID}:instructor`);
	});
});

describe("questionResultsResponseSchema", () => {
	it("wraps one question's results", () => {
		const results = {
			sessionId: SESSION_ID,
			questionId: QUESTION_ID,
			version: 1,
			responseCount: 0,
			type: "mcq",
			options: [],
		};
		expect(questionResultsResponseSchema.parse({ results })).toEqual({ results });
		expect(questionResultsResponseSchema.safeParse({ results: { ...results, type: "essay" } }).success).toBe(false);
	});
});

describe("sessionPinsResponseSchema", () => {
	const pin = { questionId: QUESTION_ID, editedSincePinned: true, answeredInSession: false };

	it("lists the pinned questions with whether each was edited since and answered in the session", () => {
		expect(sessionPinsResponseSchema.parse({ pins: [pin] })).toEqual({ pins: [pin] });
		expect(sessionPinsResponseSchema.parse({ pins: [] })).toEqual({ pins: [] });
	});

	it("requires a UUID question id and both flags as booleans", () => {
		expect(sessionPinsResponseSchema.safeParse({ pins: [{ ...pin, questionId: "not-a-uuid" }] }).success).toBe(false);
		expect(sessionPinsResponseSchema.safeParse({ pins: [{ ...pin, editedSincePinned: "yes" }] }).success).toBe(false);
		expect(sessionPinsResponseSchema.safeParse({ pins: [{ questionId: QUESTION_ID, editedSincePinned: false }] }).success).toBe(false);
		expect(sessionPinsResponseSchema.safeParse({ pins: [{ questionId: QUESTION_ID, answeredInSession: false }] }).success).toBe(false);
	});

	it("requires the pins array", () => {
		expect(sessionPinsResponseSchema.safeParse({}).success).toBe(false);
		expect(sessionPinsResponseSchema.safeParse({ pins: pin }).success).toBe(false);
	});
});
