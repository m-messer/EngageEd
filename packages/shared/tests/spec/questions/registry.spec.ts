import { describe, expect, it } from "vitest";
import {
	answerSchema,
	feedbackFor,
	feedbackVerdictSchema,
	questionFeedbackSchema,
	questionResultsSchema,
	studentQuestionSchema,
	summariseResponses,
	type Question,
} from "../../../src/questions/index.js";

const A = "6f1c8d3a-1b2c-4d5e-8f90-1234567890ab";
const B = "0d4f6a2b-3c5d-4e6f-9a0b-1c2d3e4f5a6b";
const QUESTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const SESSION_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";

const question: Pick<Question, "type" | "content"> = {
	type: "mcq",
	content: {
		allowMultiple: true,
		options: [
			{ id: A, text: "A", correct: true },
			{ id: B, text: "B", correct: false },
		],
	},
};

describe("studentQuestionSchema", () => {
	it("drops what students may not see from a stored question", () => {
		const parsed = studentQuestionSchema.parse({
			id: QUESTION_ID,
			collectionId: SESSION_ID,
			position: 0,
			prompt: "Q",
			hasResponses: false,
			...question,
		});
		expect(parsed).toEqual({
			id: QUESTION_ID,
			prompt: "Q",
			type: "mcq",
			content: { allowMultiple: true, options: [{ id: A, text: "A" }, { id: B, text: "B" }] },
		});
	});
});

describe("answerSchema", () => {
	it("is a union on type and refuses an unknown type", () => {
		expect(answerSchema.parse({ type: "mcq", optionIds: [A] })).toEqual({ type: "mcq", optionIds: [A] });
		const result = answerSchema.safeParse({ type: "essay", text: "x" });
		expect(result.error?.issues[0]?.message).toBe("Unknown answer type.");
	});
});

describe("summariseResponses", () => {
	it("dispatches by type and counts the answers as responses", () => {
		const summary = summariseResponses(
			question,
			[
				{ answer: { type: "mcq", optionIds: [A, B] }, evaluation: null },
				{ answer: { type: "mcq", optionIds: [B] }, evaluation: null },
			],
			[],
		);
		expect(summary).toEqual({
			type: "mcq",
			responseCount: 2,
			options: [
				{ optionId: A, count: 1 },
				{ optionId: B, count: 2 },
			],
		});
	});

	it("leaves an answer of another type than the question's out of the tally and the response count", () => {
		// The maths types are not in the answer union yet, so the stray entry is cast past it.
		const stray = {
			answer: { type: "mathsExpression", latex: "x" },
			evaluation: { status: "evaluated", correct: true, groupId: null, canonical: null },
		} as unknown as Parameters<typeof summariseResponses>[1][number];
		const summary = summariseResponses(question, [stray, { answer: { type: "mcq", optionIds: [A] }, evaluation: null }], []);
		expect(summary).toEqual({
			type: "mcq",
			responseCount: 1,
			options: [
				{ optionId: A, count: 1 },
				{ optionId: B, count: 0 },
			],
		});
	});

	it("gives what the caller completes into a valid results payload", () => {
		const results = questionResultsSchema.parse({
			sessionId: SESSION_ID,
			questionId: QUESTION_ID,
			version: 0,
			...summariseResponses(question, [], []),
		});
		expect(results.responseCount).toBe(0);
	});
});

describe("feedbackVerdictSchema", () => {
	it("is the verdict every question type shares", () => {
		expect(feedbackVerdictSchema.options).toEqual(["correct", "partlyCorrect", "incorrect", "unanswered", "ungraded", "checking"]);
		expect(feedbackVerdictSchema.safeParse("wrong").success).toBe(false);
	});
});

describe("questionFeedbackSchema", () => {
	it("is a union on type and refuses an unknown type", () => {
		const feedback = { type: "mcq", verdict: "correct", explanation: "", correctOptionIds: [A] };
		expect(questionFeedbackSchema.parse(feedback)).toEqual(feedback);
		expect(questionFeedbackSchema.safeParse({ ...feedback, type: "essay" }).success).toBe(false);
	});
});

describe("feedbackFor", () => {
	it("dispatches by type to the type's feedbacker", () => {
		expect(feedbackFor(question, { type: "mcq", optionIds: [A] })).toEqual({
			type: "mcq",
			verdict: "correct",
			correctOptionIds: [A],
		});
		expect(feedbackFor(question, { type: "mcq", optionIds: [A, B] })).toEqual({
			type: "mcq",
			verdict: "partlyCorrect",
			correctOptionIds: [A],
		});
		expect(feedbackFor(question, { type: "mcq", optionIds: [B] }).verdict).toBe("incorrect");
	});

	it("gives unanswered without an answer", () => {
		expect(feedbackFor(question, null)).toEqual({ type: "mcq", verdict: "unanswered", correctOptionIds: [A] });
	});

	it("counts an answer of another type than the question's as no answer", () => {
		// No second type exists yet, so the stray answer is cast past the union.
		const stray = { type: "essay", text: "x" } as unknown as Parameters<typeof feedbackFor>[1];
		expect(feedbackFor(question, stray)).toEqual({ type: "mcq", verdict: "unanswered", correctOptionIds: [A] });
	});

	it("gives what the caller completes into a valid feedback payload with the version's explanation", () => {
		const feedback = questionFeedbackSchema.parse({
			...feedbackFor(question, { type: "mcq", optionIds: [A] }),
			explanation: "A is right.",
		});
		expect(feedback).toEqual({ type: "mcq", verdict: "correct", explanation: "A is right.", correctOptionIds: [A] });
	});
});
