import { describe, expect, it } from "vitest";
import {
	currentQuestionResponseSchema,
	joinPath,
	joinSessionRequestSchema,
	participantSessionResponseSchema,
	QUESTION_CLOSED,
	studentWatchAckSchema,
	submitResponseRequestSchema,
	submitResponseResponseSchema,
	TOO_MANY_RESPONSES,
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
				questionPhase: null,
				answerRevealed: false,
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

describe("currentQuestionResponseSchema", () => {
	const OPTION = "6f1c8d3a-1b2c-4d5e-8f90-1234567890ab";
	const QUESTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

	it("carries the student view of the open question and the participant's answer, or nulls", () => {
		expect(currentQuestionResponseSchema.parse({ question: null, phase: null, answer: null, feedback: null })).toEqual({
			question: null,
			phase: null,
			answer: null,
			feedback: null,
		});
		const body = {
			question: {
				id: QUESTION_ID,
				prompt: "Q",
				type: "mcq",
				content: { allowMultiple: false, options: [{ id: OPTION, text: "A", correct: true }] },
			},
			phase: "open",
			answer: { type: "mcq", optionIds: [OPTION] },
			feedback: null,
		};
		const parsed = currentQuestionResponseSchema.parse(body);
		expect(JSON.stringify(parsed)).not.toContain("correct");
		expect(parsed.answer).toEqual(body.answer);
	});
});

describe("submitResponseRequestSchema", () => {
	const OPTION = "6f1c8d3a-1b2c-4d5e-8f90-1234567890ab";
	const QUESTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

	it("lower-cases the question id and parses the answer", () => {
		expect(
			submitResponseRequestSchema.parse({ questionId: QUESTION_ID.toUpperCase(), answer: { type: "mcq", optionIds: [OPTION] } }),
		).toEqual({ questionId: QUESTION_ID, answer: { type: "mcq", optionIds: [OPTION] } });
	});

	it("refuses extra keys, a missing answer and an unknown answer type", () => {
		const answer = { type: "mcq", optionIds: [OPTION] };
		expect(submitResponseRequestSchema.safeParse({ questionId: QUESTION_ID, answer, sessionId: SESSION_ID }).success).toBe(false);
		expect(submitResponseRequestSchema.safeParse({ questionId: QUESTION_ID }).success).toBe(false);
		expect(submitResponseRequestSchema.safeParse({ questionId: QUESTION_ID, answer: { type: "essay" } }).success).toBe(false);
	});

	it("is answered with the stored answer and when it was stored", () => {
		const body = { answer: { type: "mcq", optionIds: [OPTION] }, updatedAt: "2026-11-20T10:00:00.000Z" };
		expect(submitResponseResponseSchema.parse(body)).toEqual(body);
	});

	it("has the sentences of a closed question and of too many answers", () => {
		expect(QUESTION_CLOSED).toBe("This question is closed.");
		expect(TOO_MANY_RESPONSES).toMatch(/\S/);
	});
});
