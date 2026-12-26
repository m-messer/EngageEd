import { describe, expect, it } from "vitest";
import {
	closeQuestionRequestSchema,
	questionResultsResponseSchema,
	sessionInstructorRoom,
	sessionPinsResponseSchema,
	sessionRoom,
	setAnswerRevealedRequestSchema,
} from "../../src/sessions.js";

const SESSION_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const QUESTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

describe("session rooms", () => {
	it("names the shared and the instructor room by the lower-case id", () => {
		expect(sessionRoom(SESSION_ID.toUpperCase())).toBe(`session:${SESSION_ID}`);
		expect(sessionInstructorRoom(SESSION_ID.toUpperCase())).toBe(`session:${SESSION_ID}:instructor`);
	});
});

describe("questionResultsResponseSchema", () => {
	const results = {
		sessionId: SESSION_ID,
		questionId: QUESTION_ID,
		version: 1,
		responseCount: 0,
		type: "io.github.m-messer.engageed.mcq",
		options: [],
	};
	const question = {
		id: QUESTION_ID,
		collectionId: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
		position: 0,
		prompt: "Which?",
		explanation: "",
		revealOnClose: false,
		type: "io.github.m-messer.engageed.mcq",
		content: {
			allowMultiple: false,
			options: [
				{ id: "3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f", text: "A", correct: true },
				{ id: "4d5e6f7a-8b9c-4d0e-9f2a-3b4c5d6e7f8a", text: "B", correct: false },
			],
		},
		hasResponses: false,
		inUse: false,
		createdAt: "2026-11-22T10:00:00.000Z",
		updatedAt: "2026-11-22T10:00:00.000Z",
	};

	it("wraps one question's results with the question as the session showed it", () => {
		expect(questionResultsResponseSchema.parse({ results, question })).toEqual({ results, question });
		expect(questionResultsResponseSchema.safeParse({ results: { ...results, responseCount: -1 }, question }).success).toBe(false);
	});

	it("requires the question, so results are never drawn against another version's options", () => {
		expect(questionResultsResponseSchema.safeParse({ results }).success).toBe(false);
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

describe("closeQuestionRequestSchema", () => {
	it("names the question to close by its lower-case id", () => {
		expect(closeQuestionRequestSchema.parse({ questionId: QUESTION_ID.toUpperCase() })).toEqual({ questionId: QUESTION_ID });
	});

	it("requires a UUID question id and nothing else", () => {
		expect(closeQuestionRequestSchema.safeParse({}).success).toBe(false);
		expect(closeQuestionRequestSchema.safeParse({ questionId: "not-a-uuid" }).success).toBe(false);
		expect(closeQuestionRequestSchema.safeParse({ questionId: QUESTION_ID, revealed: true }).success).toBe(false);
	});
});

describe("setAnswerRevealedRequestSchema", () => {
	it("names the question by its lower-case id and says whether its answer is revealed", () => {
		expect(setAnswerRevealedRequestSchema.parse({ questionId: QUESTION_ID.toUpperCase(), revealed: true })).toEqual({
			questionId: QUESTION_ID,
			revealed: true,
		});
	});

	it("requires a UUID question id and the revealed flag", () => {
		expect(setAnswerRevealedRequestSchema.safeParse({ revealed: true }).success).toBe(false);
		expect(setAnswerRevealedRequestSchema.safeParse({ questionId: "not-a-uuid", revealed: true }).success).toBe(false);
		expect(setAnswerRevealedRequestSchema.safeParse({ questionId: QUESTION_ID }).success).toBe(false);
	});
});

/*
 * F14, slice retire-unions (M2): the results route's body is an envelope
 * (ADR-015), so it carries a question and its results of a type no union
 * lists, here one no plugin provides, each type's part as the server gave it.
 */
describe("questionResultsResponseSchema, for any type (M2)", () => {
	const TYPE = "org.example.hologram";
	const results = { sessionId: SESSION_ID, questionId: QUESTION_ID, version: 3, responseCount: 2, type: TYPE, angles: [40, 42] };
	const question = {
		id: QUESTION_ID,
		collectionId: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
		position: 0,
		prompt: "Which way does it face?",
		explanation: "",
		revealOnClose: false,
		type: TYPE,
		content: { frames: 3, axis: "z" },
		hasResponses: true,
		inUse: true,
		createdAt: "2026-12-21T10:00:00.000Z",
		updatedAt: "2026-12-21T10:00:00.000Z",
	};

	it("carries results and the question of any type, as given", () => {
		expect(questionResultsResponseSchema.parse({ results, question })).toEqual({ results, question });
	});

	it("still requires what core owns of both", () => {
		const { responseCount: _, ...withoutCount } = results;
		const { prompt: __, ...withoutPrompt } = question;

		expect(questionResultsResponseSchema.safeParse({ results: withoutCount, question }).success).toBe(false);
		expect(questionResultsResponseSchema.safeParse({ results: { ...results, type: "" }, question }).success).toBe(false);
		expect(questionResultsResponseSchema.safeParse({ results, question: withoutPrompt }).success).toBe(false);
	});
});
