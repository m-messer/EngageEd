import { describe, expect, it } from "vitest";
import {
	currentQuestionResponseSchema,
	joinPath,
	joinSessionRequestSchema,
	participantSessionResponseSchema,
	PREVIEW_NOT_SUPPORTED,
	previewAnswerRequestSchema,
	previewAnswerResponseSchema,
	QUESTION_CLOSED,
	studentWatchAckSchema,
	submitResponseRequestSchema,
	submitResponseResponseSchema,
	TOO_MANY_PREVIEWS,
	TOO_MANY_RESPONSES,
	UNREADABLE_ANSWER,
	UNSUPPORTED_ANSWER,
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
		// The type's plugin gives the student's content (toStudentContent), so the
		// envelope carries it as the server built it, with no correct flags.
		const body = {
			question: {
				id: QUESTION_ID,
				prompt: "Q",
				type: "mcq",
				content: { allowMultiple: false, options: [{ id: OPTION, text: "A" }] },
			},
			phase: "open",
			answer: { type: "mcq", optionIds: [OPTION] },
			feedback: null,
		};
		expect(currentQuestionResponseSchema.parse(body)).toEqual(body);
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

	// Whether the answer's type is installed is the plugin registry's to say
	// (ADR-015), so the request schema refuses only an answer with no type.
	it("refuses extra keys, a missing answer and an answer with no type", () => {
		const answer = { type: "mcq", optionIds: [OPTION] };
		expect(submitResponseRequestSchema.safeParse({ questionId: QUESTION_ID, answer, sessionId: SESSION_ID }).success).toBe(false);
		expect(submitResponseRequestSchema.safeParse({ questionId: QUESTION_ID }).success).toBe(false);
		expect(submitResponseRequestSchema.safeParse({ questionId: QUESTION_ID, answer: { optionIds: [OPTION] } }).success).toBe(false);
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

describe("previewAnswerRequestSchema", () => {
	const QUESTION_ID = "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e";

	it("takes the question and the LaTeX, trimmed", () => {
		expect(previewAnswerRequestSchema.parse({ questionId: QUESTION_ID, latex: "  \\frac{1}{2} " })).toEqual({
			questionId: QUESTION_ID,
			latex: "\\frac{1}{2}",
		});
	});

	it("refuses blank or overlong LaTeX, a malformed id and extra keys", () => {
		expect(previewAnswerRequestSchema.safeParse({ questionId: QUESTION_ID, latex: " " }).success).toBe(false);
		expect(previewAnswerRequestSchema.safeParse({ questionId: QUESTION_ID, latex: "x".repeat(501) }).success).toBe(false);
		expect(previewAnswerRequestSchema.safeParse({ questionId: "nope", latex: "x" }).success).toBe(false);
		expect(
			previewAnswerRequestSchema.safeParse({ questionId: QUESTION_ID, latex: "x", sessionId: SESSION_ID }).success,
		).toBe(false);
	});
});

describe("previewAnswerResponseSchema", () => {
	it("reads back the answer as LaTeX", () => {
		expect(previewAnswerResponseSchema.parse({ status: "read", latex: "2\\cdot x" })).toEqual({
			status: "read",
			latex: "2\\cdot x",
		});
	});

	it("says why an answer cannot be read, in a sentence of our own", () => {
		expect(previewAnswerResponseSchema.parse({ status: "unreadable", reason: UNREADABLE_ANSWER })).toEqual({
			status: "unreadable",
			reason: UNREADABLE_ANSWER,
		});
	});

	it("says when the answer is written in a form the checker cannot check, in a sentence of its own", () => {
		expect(UNSUPPORTED_ANSWER).not.toBe(UNREADABLE_ANSWER);
		expect(previewAnswerResponseSchema.parse({ status: "unreadable", reason: UNSUPPORTED_ANSWER })).toEqual({
			status: "unreadable",
			reason: UNSUPPORTED_ANSWER,
		});
	});

	it("says when the answer could not be checked, with nothing else", () => {
		expect(previewAnswerResponseSchema.parse({ status: "unchecked" })).toEqual({ status: "unchecked" });
	});

	it("refuses a verdict on correctness and an unknown status", () => {
		expect(previewAnswerResponseSchema.safeParse({ status: "read", latex: "x", correct: true }).success).toBe(false);
		expect(previewAnswerResponseSchema.safeParse({ status: "correct" }).success).toBe(false);
		expect(previewAnswerResponseSchema.safeParse({ status: "read" }).success).toBe(false);
	});
});

describe("preview sentences", () => {
	it("are plain sentences that name no checker", () => {
		for (const sentence of [UNREADABLE_ANSWER, UNSUPPORTED_ANSWER, TOO_MANY_PREVIEWS, PREVIEW_NOT_SUPPORTED]) {
			expect(sentence).toMatch(/^[A-Z].*\.$/);
			expect(sentence).not.toMatch(/STACK|SymPy|Maxima|compareExpressions/);
		}
	});
});
