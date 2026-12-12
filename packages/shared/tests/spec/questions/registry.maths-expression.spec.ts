import { describe, expect, it } from "vitest";
import {
	answerSchema,
	feedbackFor,
	type AnswerEvaluation,
	type AnswerGroup,
	QUESTION_TYPES,
	questionFeedbackSchema,
	questionInputSchema,
	questionResultsSchema,
	questionSchema,
	studentQuestionSchema,
	summariseResponses,
} from "../../../src/questions/index.js";
import { feedbackForMathsExpression, summariseMathsExpression, type MathsExpressionContent } from "../../../src/questions/legacy-maths-expression-members.js";

// Acceptance tests for F12 "maths input", slice 6 (maths-expression-api):
// the maths expression type joins the question-type registry. Each union
// knows `mathsExpression`, and `summariseResponses` and `feedbackFor`
// dispatch a maths expression question to its own summariser and
// feedbacker, which read the stored checks and the groups (ADR-013).
//
// Until the type is in the unions, its question, answers and entries are cast
// past them, so this file type-checks before and after.

const QUESTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const COLLECTION_ID = "0d4f6a2b-3c5d-4e6f-9a0b-1c2d3e4f5a6b";
const SESSION_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const FIRST_GROUP_ID = "6f1c8d3a-1b2c-4d5e-8f90-1234567890ab";
const SECOND_GROUP_ID = "7a2d9e4b-2c3d-4e6f-9a01-234567890abc";
const CREATED_AT = "2026-11-27T09:00:00.000Z";

const content: MathsExpressionContent = { acceptedAnswers: ["2x+2", "2(x+1)"], maxGroups: 10 };

/** The maths expression question, cast past the registry's unions while they lack the type. */
const question = { type: "mathsExpression", content } as unknown as Parameters<typeof summariseResponses>[0];

const groups: AnswerGroup[] = [
	{ id: FIRST_GROUP_ID, position: 0, canonical: "2x+2", correct: true },
	{ id: SECOND_GROUP_ID, position: 1, canonical: "2x+1", correct: false },
];

const answer = (latex: string) => ({ type: "mathsExpression", latex });

type Entry = Parameters<typeof summariseResponses>[1][number];

const entry = (latex: string, evaluation: AnswerEvaluation | null) => ({ answer: answer(latex), evaluation }) as unknown as Entry;

const inGroup = (groupId: string | null, correct: boolean): AnswerEvaluation => ({
	status: "evaluated",
	correct,
	groupId,
	canonical: null,
});

const storedQuestion = {
	id: QUESTION_ID,
	collectionId: COLLECTION_ID,
	type: "mathsExpression",
	position: 0,
	prompt: "Simplify $2(x+1)$.",
	content,
	explanation: "Expand the bracket.",
	revealOnClose: false,
	hasResponses: false,
	inUse: false,
	createdAt: CREATED_AT,
	updatedAt: CREATED_AT,
};

describe("the question-type registry with maths expression", () => {
	it("lists mathsExpression among the question types", () => {
		expect(QUESTION_TYPES).toContain("mathsExpression");
	});

	it("reads a stored maths expression question, with maxGroups 10 when the stored content leaves it out", () => {
		expect(questionSchema.parse(storedQuestion)).toEqual(storedQuestion);
		const { maxGroups: _left, ...withoutMaxGroups } = content;
		expect(questionSchema.parse({ ...storedQuestion, content: withoutMaxGroups }).content).toEqual(content);
	});

	it("takes a maths expression question as the instructor sends it, and refuses bad content", () => {
		const input = { type: "mathsExpression", prompt: "Simplify", content: { acceptedAnswers: [" x+1 "], maxGroups: 5 } };
		expect(questionInputSchema.parse(input)).toEqual({ ...input, content: { acceptedAnswers: ["x+1"], maxGroups: 5 } });
		expect(questionInputSchema.safeParse({ ...input, content: { acceptedAnswers: [] } }).success).toBe(false);
		expect(questionInputSchema.safeParse({ ...input, content: { acceptedAnswers: ["x", "x"] } }).success).toBe(false);
		expect(questionInputSchema.safeParse({ ...input, content: { acceptedAnswers: ["x"], maxGroups: 51 } }).success).toBe(false);
	});

	it("shows a student the prompt and empty content, never an accepted answer", () => {
		const parsed = studentQuestionSchema.parse({ id: QUESTION_ID, type: "mathsExpression", prompt: "Simplify", content: {} });
		expect(parsed).toEqual({ id: QUESTION_ID, type: "mathsExpression", prompt: "Simplify", content: {} });
		expect(
			studentQuestionSchema.safeParse({ id: QUESTION_ID, type: "mathsExpression", prompt: "Simplify", content }).success,
		).toBe(false);
	});

	it("takes a maths expression answer as LaTeX and refuses one that is too long or has control characters", () => {
		expect(answerSchema.parse({ type: "mathsExpression", latex: " 2x+2 " })).toEqual({ type: "mathsExpression", latex: "2x+2" });
		expect(answerSchema.safeParse({ type: "mathsExpression", latex: "x".repeat(501) }).success).toBe(false);
		expect(answerSchema.safeParse({ type: "mathsExpression", latex: "x\u0007" }).success).toBe(false);
		expect(answerSchema.safeParse({ type: "mathsExpression", latex: "x‮" }).success).toBe(false);
		expect(answerSchema.safeParse({ type: "mathsExpression", latex: "x", extra: true }).success).toBe(false);
	});

	it("knows maths expression results and feedback", () => {
		const results = {
			sessionId: SESSION_ID,
			questionId: QUESTION_ID,
			version: 3,
			responseCount: 1,
			type: "mathsExpression",
			groups: [{ id: FIRST_GROUP_ID, latex: "2x+2", count: 1, correct: true }],
			otherCount: 0,
			checkingCount: 0,
			uncheckedCount: 0,
		};
		expect(questionResultsSchema.parse(results)).toEqual(results);
		const feedback = {
			type: "mathsExpression",
			verdict: "checking",
			explanation: "",
			acceptedAnswers: ["2x+2"],
			checkFailed: false,
		};
		expect(questionFeedbackSchema.parse(feedback)).toEqual(feedback);
	});
});

describe("summariseResponses for a maths expression question", () => {
	it("dispatches to summariseMathsExpression and counts every answer of the type as a response", () => {
		const entries = [
			entry("2x+2", inGroup(FIRST_GROUP_ID, true)),
			entry("2(x+1)", inGroup(FIRST_GROUP_ID, true)),
			entry("2x+1", inGroup(SECOND_GROUP_ID, false)),
			entry("x^2", inGroup(null, false)),
			entry("y", null),
			entry("z", { status: "failed", reason: "timeout" }),
		];

		const summary = summariseResponses(question, entries, groups);

		expect(summary).toEqual({
			...summariseMathsExpression(content, entries as never, groups),
			responseCount: 6,
		});
		expect(summary).toEqual({
			type: "mathsExpression",
			responseCount: 6,
			groups: [
				{ id: FIRST_GROUP_ID, latex: "2x+2", count: 2, correct: true },
				{ id: SECOND_GROUP_ID, latex: "2x+1", count: 1, correct: false },
			],
			otherCount: 1,
			checkingCount: 1,
			uncheckedCount: 1,
		});
	});

	it("leaves a multiple-choice answer out of a maths expression question's tally", () => {
		const stray = { answer: { type: "mcq", optionIds: [FIRST_GROUP_ID] }, evaluation: null } as Entry;

		const summary = summariseResponses(question, [stray, entry("2x+2", inGroup(FIRST_GROUP_ID, true))], groups);

		expect(summary).toMatchObject({ type: "mathsExpression", responseCount: 1, checkingCount: 0 });
	});

	it("gives what the caller completes into a valid results payload", () => {
		const results = questionResultsSchema.parse({
			sessionId: SESSION_ID,
			questionId: QUESTION_ID,
			version: 0,
			...summariseResponses(question, [entry("y", null)], groups),
		});
		expect(results).toMatchObject({ type: "mathsExpression", responseCount: 1, checkingCount: 1 });
	});
});

describe("feedbackFor a maths expression question", () => {
	const ask = (latex: string | null, evaluation: AnswerEvaluation | null) =>
		feedbackFor(question, (latex === null ? null : answer(latex)) as Parameters<typeof feedbackFor>[1], evaluation, groups);

	it("dispatches to feedbackForMathsExpression", () => {
		const evaluation = inGroup(FIRST_GROUP_ID, true);
		expect(ask("2x+2", evaluation)).toEqual(feedbackForMathsExpression(content, answer("2x+2") as never, evaluation, groups));
	});

	it("gives checking, could not check, correct and incorrect from the stored check, with the accepted answers", () => {
		expect(ask("y", null)).toEqual({
			type: "mathsExpression",
			verdict: "checking",
			checkFailed: false,
			acceptedAnswers: ["2x+2", "2(x+1)"],
		});
		expect(ask("y", { status: "failed", reason: "unavailable" })).toEqual({
			type: "mathsExpression",
			verdict: "ungraded",
			checkFailed: true,
			acceptedAnswers: ["2x+2", "2(x+1)"],
		});
		expect(ask("2(x+1)", inGroup(FIRST_GROUP_ID, true)).verdict).toBe("correct");
		expect(ask("2x+1", inGroup(SECOND_GROUP_ID, false)).verdict).toBe("incorrect");
		expect(ask(null, null)).toMatchObject({ verdict: "unanswered", checkFailed: false });
	});

	it("counts a multiple-choice answer to a maths expression question as no answer", () => {
		const stray = { type: "mcq", optionIds: [FIRST_GROUP_ID] } as Parameters<typeof feedbackFor>[1];
		expect(feedbackFor(question, stray, null, groups)).toMatchObject({ type: "mathsExpression", verdict: "unanswered" });
	});

	it("gives what the caller completes into a valid feedback payload", () => {
		const feedback = questionFeedbackSchema.parse({ ...ask("y", null), explanation: "Expand the bracket." });
		expect(feedback).toMatchObject({ type: "mathsExpression", verdict: "checking", explanation: "Expand the bracket." });
	});
});
