import { describe, expect, it } from "vitest";
import {
	mathsExpressionAnswerSchema,
	mathsExpressionContentInputSchema,
	mathsExpressionContentSchema,
	mathsExpressionFeedbackSchema,
	mathsExpressionQuestionInputSchema,
	mathsExpressionResultsSchema,
	mathsExpressionStudentContentSchema,
} from "../../../src/questions/maths-expression.js";

const GROUP_ID = "6f1c8d3a-1b2c-4d5e-8f90-1234567890ab";
const QUESTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const SESSION_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";

describe("mathsExpressionContentSchema", () => {
	it("stores one to five accepted answers and shows 10 groups unless told", () => {
		expect(mathsExpressionContentSchema.parse({ acceptedAnswers: ["x+1"] })).toEqual({ acceptedAnswers: ["x+1"], maxGroups: 10 });
		expect(mathsExpressionContentSchema.safeParse({ acceptedAnswers: [] }).success).toBe(false);
		expect(mathsExpressionContentSchema.safeParse({ acceptedAnswers: Array(6).fill("x") }).success).toBe(false);
	});
});

describe("mathsExpressionContentInputSchema", () => {
	it("trims the accepted answers and leaves maxGroups out when not sent", () => {
		expect(mathsExpressionContentInputSchema.parse({ acceptedAnswers: [" x+1 ", "1+x"] })).toEqual({
			acceptedAnswers: ["x+1", "1+x"],
		});
		expect(mathsExpressionContentInputSchema.parse({ acceptedAnswers: ["x"], maxGroups: 50 }).maxGroups).toBe(50);
	});

	it("refuses no accepted answer, more than five, a blank one or the same one twice", () => {
		const accepts = (content: unknown) => mathsExpressionContentInputSchema.safeParse(content).success;
		expect(accepts({ acceptedAnswers: [] })).toBe(false);
		expect(accepts({ acceptedAnswers: ["a", "b", "c", "d", "e", "f"] })).toBe(false);
		expect(accepts({ acceptedAnswers: [" "] })).toBe(false);
		expect(accepts({ acceptedAnswers: ["x", " x"] })).toBe(false);
		expect(accepts({ acceptedAnswers: ["x".repeat(501)] })).toBe(false);
		expect(accepts({ acceptedAnswers: ["x"], maxGroups: 0 })).toBe(false);
		expect(accepts({ acceptedAnswers: ["x"], maxGroups: 51 })).toBe(false);
	});

	it("is the content of a maths expression question as the instructor sends it", () => {
		const input = { type: "mathsExpression", prompt: "Simplify", content: { acceptedAnswers: ["x"] } };
		expect(mathsExpressionQuestionInputSchema.parse(input)).toEqual(input);
	});
});

describe("mathsExpressionStudentContentSchema", () => {
	it("is empty and refuses anything that would give an accepted answer away", () => {
		expect(mathsExpressionStudentContentSchema.parse({})).toEqual({});
		expect(mathsExpressionStudentContentSchema.safeParse({ acceptedAnswers: ["x"] }).success).toBe(false);
	});
});

describe("mathsExpressionAnswerSchema", () => {
	it("is LaTeX with the type, and nothing else", () => {
		expect(mathsExpressionAnswerSchema.parse({ type: "mathsExpression", latex: " x " })).toEqual({
			type: "mathsExpression",
			latex: "x",
		});
		expect(mathsExpressionAnswerSchema.safeParse({ type: "mathsExpression", latex: "x", extra: 1 }).success).toBe(false);
		expect(mathsExpressionAnswerSchema.safeParse({ type: "mathsExpression", latex: "x".repeat(501) }).success).toBe(false);
		expect(mathsExpressionAnswerSchema.safeParse({ type: "mathsExpression", latex: "x‮" }).success).toBe(false);
	});
});

describe("mathsExpressionResultsSchema", () => {
	it("carries the shared results fields, the groups and the answers in none of them", () => {
		const results = {
			sessionId: SESSION_ID,
			questionId: QUESTION_ID,
			version: 2,
			responseCount: 6,
			type: "mathsExpression",
			groups: [{ id: GROUP_ID, latex: "x+1", count: 3, correct: true }],
			otherCount: 1,
			checkingCount: 1,
			uncheckedCount: 1,
		};
		expect(mathsExpressionResultsSchema.parse(results)).toEqual(results);
		expect(mathsExpressionResultsSchema.safeParse({ ...results, otherCount: -1 }).success).toBe(false);
		const tooMany = Array.from({ length: 51 }, () => results.groups[0]);
		expect(mathsExpressionResultsSchema.safeParse({ ...results, groups: tooMany }).success).toBe(false);
	});
});

describe("mathsExpressionFeedbackSchema", () => {
	it("carries the verdict, the accepted answers and whether the check failed", () => {
		const feedback = { type: "mathsExpression", verdict: "checking", explanation: "", acceptedAnswers: ["x"], checkFailed: false };
		expect(mathsExpressionFeedbackSchema.parse(feedback)).toEqual(feedback);
		expect(mathsExpressionFeedbackSchema.safeParse({ ...feedback, checkFailed: undefined }).success).toBe(false);
	});
});
