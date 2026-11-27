import { describe, expect, it } from "vitest";
import {
	STACK_ANSWER_TESTS,
	stackAnswerSchema,
	stackContentInputSchema,
	stackContentSchema,
	stackFeedbackSchema,
	stackResultsSchema,
	stackStudentContentSchema,
} from "../../../src/questions/stack.js";

const QUESTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const SESSION_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";

describe("stackContentSchema", () => {
	it("stores a teacher answer and an answer test, showing 10 groups unless told", () => {
		expect(stackContentSchema.parse({ teacherAnswer: "(x+1)^2", answerTest: "FacForm" })).toEqual({
			teacherAnswer: "(x+1)^2",
			answerTest: "FacForm",
			maxGroups: 10,
		});
	});
});

describe("stackContentInputSchema", () => {
	it("offers the four answer tests", () => {
		expect(STACK_ANSWER_TESTS).toEqual(["AlgEquiv", "EqualComAss", "FacForm", "Expanded"]);
		for (const answerTest of STACK_ANSWER_TESTS) {
			expect(stackContentInputSchema.parse({ teacherAnswer: "x", answerTest })).toEqual({ teacherAnswer: "x", answerTest });
		}
	});

	it("refuses a blank or long teacher answer, another answer test and a bad maxGroups", () => {
		const accepts = (content: unknown) => stackContentInputSchema.safeParse(content).success;
		expect(accepts({ teacherAnswer: " ", answerTest: "AlgEquiv" })).toBe(false);
		expect(accepts({ teacherAnswer: "x".repeat(501), answerTest: "AlgEquiv" })).toBe(false);
		expect(accepts({ teacherAnswer: "x", answerTest: "NumRelative" })).toBe(false);
		expect(accepts({ teacherAnswer: "x" })).toBe(false);
		expect(accepts({ teacherAnswer: "x", answerTest: "AlgEquiv", maxGroups: 51 })).toBe(false);
	});
});

describe("stackStudentContentSchema", () => {
	it("is empty and refuses anything that would give the teacher answer away", () => {
		expect(stackStudentContentSchema.parse({})).toEqual({});
		expect(stackStudentContentSchema.safeParse({ teacherAnswer: "x" }).success).toBe(false);
	});
});

describe("stackAnswerSchema", () => {
	it("is LaTeX with the type, and nothing else", () => {
		expect(stackAnswerSchema.parse({ type: "stack", latex: "x" })).toEqual({ type: "stack", latex: "x" });
		expect(stackAnswerSchema.safeParse({ type: "stack", latex: "x", extra: 1 }).success).toBe(false);
		expect(stackAnswerSchema.safeParse({ type: "mathsExpression", latex: "x" }).success).toBe(false);
	});
});

describe("stackResultsSchema and stackFeedbackSchema", () => {
	it("share the grouped shapes of the maths expression type", () => {
		const results = {
			sessionId: SESSION_ID,
			questionId: QUESTION_ID,
			version: 0,
			responseCount: 0,
			type: "stack",
			groups: [],
			otherCount: 0,
			checkingCount: 0,
			uncheckedCount: 0,
		};
		expect(stackResultsSchema.parse(results)).toEqual(results);
		const feedback = { type: "stack", verdict: "ungraded", explanation: "", acceptedAnswers: ["x"], checkFailed: true };
		expect(stackFeedbackSchema.parse(feedback)).toEqual(feedback);
	});
});
