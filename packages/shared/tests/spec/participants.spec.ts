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
import { QUESTION_TYPE_MAX_LENGTH, UNKNOWN_ANSWER_TYPE } from "../../src/questions/envelope.js";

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
				resultsShown: false,
				updatedAt: "2026-11-19T10:00:00.000Z",
				qa: { open: false, slot: false, perMinute: 5 },
				joinCode: "ABC234",
				collectionTitle: "Week 3",
			},
		};
		expect(participantSessionResponseSchema.parse(body)).toEqual(body);
	});
});

/*
 * F18, slice api-settings: a participant's session extends the session state,
 * so it carries the same Q&A state everyone watching is told, and never the
 * instructor's settings.
 */
describe("participantSessionResponseSchema's Q&A state (F18)", () => {
	const participant = { id: PARTICIPANT_ID, displayName: "Sam" };
	const session = {
		sessionId: SESSION_ID,
		status: "live",
		currentQuestionId: null,
		questionPhase: null,
		answerRevealed: false,
		resultsShown: false,
		updatedAt: "2027-01-01T10:00:00.000Z",
		joinCode: "ABC234",
		collectionTitle: "Week 3",
	};

	it("carries qa: whether the student may ask, whether a Q&A slot is on screen, and the limit", () => {
		const body = { participant, session: { ...session, qa: { open: true, slot: false, perMinute: 5 } } };
		expect(participantSessionResponseSchema.strict().parse(body)).toEqual(body);
	});

	it("requires qa", () => {
		expect(participantSessionResponseSchema.safeParse({ participant, session }).success).toBe(false);
	});

	it("refuses the instructor's settings in its place and a limit outside 1 to 30", () => {
		expect(participantSessionResponseSchema.safeParse({ participant, session: { ...session, qa: { enabled: true, perMinute: 5 } } }).success).toBe(false);
		for (const perMinute of [0, 31]) {
			expect(
				participantSessionResponseSchema.safeParse({ participant, session: { ...session, qa: { open: false, slot: false, perMinute } } }).success,
				String(perMinute),
			).toBe(false);
		}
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
				type: "io.github.m-messer.engageed.mcq",
				content: { allowMultiple: false, options: [{ id: OPTION, text: "A" }] },
			},
			phase: "open",
			answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [OPTION] },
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
			submitResponseRequestSchema.parse({ questionId: QUESTION_ID.toUpperCase(), answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [OPTION] } }),
		).toEqual({ questionId: QUESTION_ID, answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [OPTION] } });
	});

	// Whether the answer's type is installed is the plugin registry's to say
	// (ADR-015), so the request schema refuses only an answer with no type.
	it("refuses extra keys, a missing answer and an answer with no type", () => {
		const answer = { type: "io.github.m-messer.engageed.mcq", optionIds: [OPTION] };
		expect(submitResponseRequestSchema.safeParse({ questionId: QUESTION_ID, answer, sessionId: SESSION_ID }).success).toBe(false);
		expect(submitResponseRequestSchema.safeParse({ questionId: QUESTION_ID }).success).toBe(false);
		expect(submitResponseRequestSchema.safeParse({ questionId: QUESTION_ID, answer: { optionIds: [OPTION] } }).success).toBe(false);
	});

	it("is answered with the stored answer and when it was stored", () => {
		const body = { answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [OPTION] }, updatedAt: "2026-11-20T10:00:00.000Z" };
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

/*
 * F14, slice retire-unions (M2): the participant routes' bodies are envelopes
 * (ADR-015). Core owns the fields around a question, an answer and a
 * feedback; the type's own part is the plugin registry's to parse, so these
 * schemas carry a type no union lists, here one no plugin provides, as given.
 */
describe("the participant routes' bodies, for any type (M2)", () => {
	const QUESTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
	const TYPE = "org.example.hologram";

	it("carry a current question, its answer and its feedback of any type, each type's part as the server gave it", () => {
		const body = {
			question: { id: QUESTION_ID, prompt: "Which way does it face?", type: TYPE, content: { frames: 3, axis: "z" } },
			phase: "closed",
			answer: { type: TYPE, angle: 42 },
			feedback: { type: TYPE, verdict: "correct", explanation: "It faces north.", angle: 40 },
		};

		expect(currentQuestionResponseSchema.parse(body)).toEqual(body);
	});

	it("still require what core owns: the question's id and prompt, the answer's type and the feedback's verdict", () => {
		const question = { id: QUESTION_ID, prompt: "Q", type: TYPE, content: {} };
		const answer = { type: TYPE, angle: 42 };
		const feedback = { type: TYPE, verdict: "correct", explanation: "" };
		const body = { question, phase: "closed", answer, feedback };

		expect(currentQuestionResponseSchema.safeParse({ ...body, question: { ...question, id: "nope" } }).success).toBe(false);
		expect(currentQuestionResponseSchema.safeParse({ ...body, question: { id: QUESTION_ID, type: TYPE, content: {} } }).success).toBe(false);
		expect(currentQuestionResponseSchema.safeParse({ ...body, answer: { angle: 42 } }).success).toBe(false);
		expect(currentQuestionResponseSchema.safeParse({ ...body, feedback: { type: TYPE, explanation: "" } }).success).toBe(false);
	});

	it("take an answer of any type with its own fields, lower-casing the question id", () => {
		const answer = { type: TYPE, angle: 42, note: "about north" };

		expect(submitResponseRequestSchema.parse({ questionId: QUESTION_ID.toUpperCase(), answer })).toEqual({ questionId: QUESTION_ID, answer });
	});

	it("refuse an answer with no type, a blank one or one longer than any plugin id, in the contract's words", () => {
		for (const answer of [{ angle: 42 }, { type: "", angle: 42 }, { type: "x".repeat(QUESTION_TYPE_MAX_LENGTH + 1), angle: 42 }]) {
			const result = submitResponseRequestSchema.safeParse({ questionId: QUESTION_ID, answer });

			expect(result.error?.issues[0]?.message, JSON.stringify(answer)).toBe(UNKNOWN_ANSWER_TYPE);
		}
	});

	it("answer with the stored answer of any type, as stored", () => {
		const body = { answer: { type: TYPE, angle: 42 }, updatedAt: "2026-12-21T10:00:00.000Z" };

		expect(submitResponseResponseSchema.parse(body)).toEqual(body);
	});
});
