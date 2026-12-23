import { describe, expect, it } from "vitest";
import type { AnswerEvaluation, AnswerGroup } from "@engageed/plugin-sdk";
import {
	feedbackForMathsExpression,
	mathsExpressionAnswerSchema,
	mathsExpressionContentInputSchema,
	mathsExpressionContentSchema,
	mathsExpressionFeedbackSchema,
	mathsExpressionQuestionInputSchema,
	mathsExpressionResultsSchema,
	mathsExpressionStudentContentSchema,
	mathsExpressionStudentQuestionSchema,
	summariseMathsExpression,
	type MathsExpressionAnswer,
	type MathsExpressionContent,
	type MathsExpressionEntry,
} from "../../src/schemas.js";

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
		const input = { type: "io.github.m-messer.engageed.maths-expression", prompt: "Simplify", content: { acceptedAnswers: ["x"] } };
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
		expect(mathsExpressionAnswerSchema.parse({ type: "io.github.m-messer.engageed.maths-expression", latex: " x " })).toEqual({
			type: "io.github.m-messer.engageed.maths-expression",
			latex: "x",
		});
		expect(mathsExpressionAnswerSchema.safeParse({ type: "io.github.m-messer.engageed.maths-expression", latex: "x", extra: 1 }).success).toBe(false);
		expect(mathsExpressionAnswerSchema.safeParse({ type: "io.github.m-messer.engageed.maths-expression", latex: "x".repeat(501) }).success).toBe(false);
		expect(mathsExpressionAnswerSchema.safeParse({ type: "io.github.m-messer.engageed.maths-expression", latex: "x‮" }).success).toBe(false);
	});
});

describe("mathsExpressionResultsSchema", () => {
	it("carries the shared results fields, the groups and the answers in none of them", () => {
		const results = {
			sessionId: SESSION_ID,
			questionId: QUESTION_ID,
			version: 2,
			responseCount: 6,
			type: "io.github.m-messer.engageed.maths-expression",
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
		const feedback = { type: "io.github.m-messer.engageed.maths-expression", verdict: "checking", explanation: "", acceptedAnswers: ["x"], checkFailed: false };
		expect(mathsExpressionFeedbackSchema.parse(feedback)).toEqual(feedback);
		expect(mathsExpressionFeedbackSchema.safeParse({ ...feedback, checkFailed: undefined }).success).toBe(false);
	});
});

describe("mathsExpressionStudentQuestionSchema", () => {
	it("is a prompt with empty content, and refuses a question that carries an accepted answer", () => {
		const studentQuestion = { id: QUESTION_ID, prompt: "Simplify", type: "io.github.m-messer.engageed.maths-expression", content: {} };
		expect(mathsExpressionStudentQuestionSchema.parse(studentQuestion)).toEqual(studentQuestion);
		const leaking = { ...studentQuestion, content: { acceptedAnswers: ["x"], maxGroups: 10 } };
		expect(mathsExpressionStudentQuestionSchema.safeParse(leaking).success).toBe(false);
	});
});

const FIRST_GROUP_ID = "0d4f6a2b-3c5d-4e6f-9a0b-1c2d3e4f5a6b";
const SECOND_GROUP_ID = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const THIRD_GROUP_ID = "3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f";
const UNKNOWN_GROUP_ID = "4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f8a";

const content: MathsExpressionContent = { acceptedAnswers: ["2x+2", "2(x+1)"], maxGroups: 10 };

const firstGroup: AnswerGroup = { id: FIRST_GROUP_ID, position: 0, canonical: "2x+2", correct: true };
const secondGroup: AnswerGroup = { id: SECOND_GROUP_ID, position: 1, canonical: "2x+1", correct: false };
const thirdGroup: AnswerGroup = { id: THIRD_GROUP_ID, position: 2, canonical: "x^2", correct: false };

function answer(latex: string): MathsExpressionAnswer {
	return { type: "io.github.m-messer.engageed.maths-expression", latex };
}

function inGroup(groupId: string | null, correct = false): AnswerEvaluation {
	return { status: "evaluated", correct, groupId, canonical: null };
}

function entry(evaluation: AnswerEvaluation | null, latex = "x"): MathsExpressionEntry {
	return { answer: answer(latex), evaluation };
}

describe("summariseMathsExpression", () => {
	it("lists every group given with a count of zero when nobody has answered", () => {
		expect(summariseMathsExpression(content, [], [firstGroup, secondGroup])).toEqual({
			type: "io.github.m-messer.engageed.maths-expression",
			groups: [
				{ id: FIRST_GROUP_ID, latex: "2x+2", count: 0, correct: true },
				{ id: SECOND_GROUP_ID, latex: "2x+1", count: 0, correct: false },
			],
			otherCount: 0,
			checkingCount: 0,
			uncheckedCount: 0,
		});
	});

	it("gives all zeros and no groups when there are neither answers nor groups", () => {
		expect(summariseMathsExpression(content, [], [])).toEqual({
			type: "io.github.m-messer.engageed.maths-expression",
			groups: [],
			otherCount: 0,
			checkingCount: 0,
			uncheckedCount: 0,
		});
	});

	it("counts an answer not checked yet as checking", () => {
		const summary = summariseMathsExpression(content, [entry(null), entry(null)], [firstGroup]);
		expect(summary).toEqual({
			type: "io.github.m-messer.engageed.maths-expression",
			groups: [{ id: FIRST_GROUP_ID, latex: "2x+2", count: 0, correct: true }],
			otherCount: 0,
			checkingCount: 2,
			uncheckedCount: 0,
		});
	});

	it("counts a failed check, for any reason, as could not check", () => {
		const failures: AnswerEvaluation[] = [
			{ status: "failed", reason: "timeout" },
			{ status: "failed", reason: "unavailable" },
			{ status: "failed", reason: "rejected" },
		];
		const summary = summariseMathsExpression(content, failures.map((failure) => entry(failure)), [firstGroup]);
		expect(summary).toEqual({
			type: "io.github.m-messer.engageed.maths-expression",
			groups: [{ id: FIRST_GROUP_ID, latex: "2x+2", count: 0, correct: true }],
			otherCount: 0,
			checkingCount: 0,
			uncheckedCount: 3,
		});
	});

	it("counts a checked answer in the group it joined", () => {
		const summary = summariseMathsExpression(
			content,
			[entry(inGroup(FIRST_GROUP_ID, true)), entry(inGroup(SECOND_GROUP_ID)), entry(inGroup(FIRST_GROUP_ID, true))],
			[firstGroup, secondGroup],
		);
		expect(summary).toEqual({
			type: "io.github.m-messer.engageed.maths-expression",
			groups: [
				{ id: FIRST_GROUP_ID, latex: "2x+2", count: 2, correct: true },
				{ id: SECOND_GROUP_ID, latex: "2x+1", count: 1, correct: false },
			],
			otherCount: 0,
			checkingCount: 0,
			uncheckedCount: 0,
		});
	});

	it("counts a checked answer in no group, or in a group not given, as Other", () => {
		const summary = summariseMathsExpression(
			content,
			[entry(inGroup(null)), entry(inGroup(UNKNOWN_GROUP_ID, true)), entry(inGroup(FIRST_GROUP_ID, true))],
			[firstGroup],
		);
		expect(summary).toEqual({
			type: "io.github.m-messer.engageed.maths-expression",
			groups: [{ id: FIRST_GROUP_ID, latex: "2x+2", count: 1, correct: true }],
			otherCount: 2,
			checkingCount: 0,
			uncheckedCount: 0,
		});
	});

	it("counts every checked answer as Other when the question has no groups", () => {
		const summary = summariseMathsExpression(content, [entry(inGroup(FIRST_GROUP_ID, true)), entry(inGroup(null))], []);
		expect(summary).toEqual({ type: "io.github.m-messer.engageed.maths-expression", groups: [], otherCount: 2, checkingCount: 0, uncheckedCount: 0 });
	});

	it("counts each answer in exactly one place", () => {
		const entries = [
			entry(null),
			entry({ status: "failed", reason: "timeout" }),
			entry(inGroup(FIRST_GROUP_ID, true)),
			entry(inGroup(SECOND_GROUP_ID)),
			entry(inGroup(SECOND_GROUP_ID)),
			entry(inGroup(null)),
			entry(inGroup(UNKNOWN_GROUP_ID)),
		];
		const summary = summariseMathsExpression(content, entries, [firstGroup, secondGroup, thirdGroup]);
		const inGroups = summary.groups.reduce((total, group) => total + group.count, 0);
		expect(inGroups + summary.otherCount + summary.checkingCount + summary.uncheckedCount).toBe(entries.length);
		expect(summary).toEqual({
			type: "io.github.m-messer.engageed.maths-expression",
			groups: [
				{ id: SECOND_GROUP_ID, latex: "2x+1", count: 2, correct: false },
				{ id: FIRST_GROUP_ID, latex: "2x+2", count: 1, correct: true },
				{ id: THIRD_GROUP_ID, latex: "x^2", count: 0, correct: false },
			],
			otherCount: 2,
			checkingCount: 1,
			uncheckedCount: 1,
		});
	});

	it("orders the groups by count, highest first, then by position, whatever order they are given in", () => {
		const entries = [entry(inGroup(THIRD_GROUP_ID)), entry(inGroup(SECOND_GROUP_ID))];
		const summary = summariseMathsExpression(content, entries, [thirdGroup, secondGroup, firstGroup]);
		expect(summary.groups.map((group) => group.id)).toEqual([SECOND_GROUP_ID, THIRD_GROUP_ID, FIRST_GROUP_ID]);
	});

	it("leaves the groups it is given in their order", () => {
		const groups = [thirdGroup, secondGroup, firstGroup];
		summariseMathsExpression(content, [entry(inGroup(FIRST_GROUP_ID, true))], groups);
		expect(groups).toEqual([thirdGroup, secondGroup, firstGroup]);
	});

	it("takes each group's maths and correctness from the group, not from the answers' checks", () => {
		const readBack: AnswerEvaluation = { status: "evaluated", correct: false, groupId: FIRST_GROUP_ID, canonical: "2\\cdot x+2" };
		const summary = summariseMathsExpression(content, [entry(readBack, "2*x+2")], [firstGroup]);
		expect(summary.groups).toEqual([{ id: FIRST_GROUP_ID, latex: "2x+2", count: 1, correct: true }]);
	});

	it("lists every group, however few the question shows at first", () => {
		const summary = summariseMathsExpression(
			{ ...content, maxGroups: 1 },
			[entry(inGroup(SECOND_GROUP_ID)), entry(inGroup(THIRD_GROUP_ID))],
			[firstGroup, secondGroup, thirdGroup],
		);
		expect(summary.groups).toHaveLength(3);
		expect(summary.otherCount).toBe(0);
	});

	it("gives what the caller completes into a valid results payload", () => {
		const summary = summariseMathsExpression(content, [entry(inGroup(FIRST_GROUP_ID, true)), entry(null)], [firstGroup]);
		const results = { sessionId: SESSION_ID, questionId: QUESTION_ID, version: 1, responseCount: 2, ...summary };
		expect(mathsExpressionResultsSchema.parse(results)).toEqual(results);
	});
});

describe("feedbackForMathsExpression", () => {
	const correctCheck = inGroup(FIRST_GROUP_ID, true);

	it("gives unanswered without an answer, even when a check is passed", () => {
		const unanswered = { type: "io.github.m-messer.engageed.maths-expression", verdict: "unanswered", acceptedAnswers: ["2x+2", "2(x+1)"], checkFailed: false };
		expect(feedbackForMathsExpression(content, null, null, [])).toEqual(unanswered);
		expect(feedbackForMathsExpression(content, null, correctCheck, [firstGroup])).toEqual(unanswered);
		expect(feedbackForMathsExpression(content, null, { status: "failed", reason: "timeout" }, [])).toEqual(unanswered);
	});

	it("gives checking for an answer not checked yet", () => {
		expect(feedbackForMathsExpression(content, answer("2x+2"), null, [firstGroup])).toEqual({
			type: "io.github.m-messer.engageed.maths-expression",
			verdict: "checking",
			acceptedAnswers: ["2x+2", "2(x+1)"],
			checkFailed: false,
		});
	});

	it("gives no verdict and says the check failed, for any reason", () => {
		for (const reason of ["timeout", "unavailable", "rejected"] as const) {
			expect(feedbackForMathsExpression(content, answer("2x+2"), { status: "failed", reason }, [firstGroup])).toEqual({
				type: "io.github.m-messer.engageed.maths-expression",
				verdict: "ungraded",
				acceptedAnswers: ["2x+2", "2(x+1)"],
				checkFailed: true,
			});
		}
	});

	it("gives correct or incorrect from the stored check", () => {
		expect(feedbackForMathsExpression(content, answer("2(1+x)"), correctCheck, [firstGroup])).toEqual({
			type: "io.github.m-messer.engageed.maths-expression",
			verdict: "correct",
			acceptedAnswers: ["2x+2", "2(x+1)"],
			checkFailed: false,
		});
		expect(feedbackForMathsExpression(content, answer("2x+1"), inGroup(SECOND_GROUP_ID, false), [firstGroup, secondGroup])).toEqual({
			type: "io.github.m-messer.engageed.maths-expression",
			verdict: "incorrect",
			acceptedAnswers: ["2x+2", "2(x+1)"],
			checkFailed: false,
		});
	});

	it("takes the verdict from the check even when the answer counts as Other", () => {
		expect(feedbackForMathsExpression(content, answer("2+2x"), inGroup(null, true), []).verdict).toBe("correct");
		expect(feedbackForMathsExpression(content, answer("y"), inGroup(null, false), []).verdict).toBe("incorrect");
	});

	it("is not changed by the groups", () => {
		const contradicting: AnswerGroup = { ...firstGroup, correct: false };
		const withoutGroups = feedbackForMathsExpression(content, answer("2x+2"), correctCheck, []);
		expect(feedbackForMathsExpression(content, answer("2x+2"), correctCheck, [contradicting])).toEqual(withoutGroups);
		expect(withoutGroups.verdict).toBe("correct");
	});

	it("shows every accepted answer in the content's order", () => {
		const five: MathsExpressionContent = { acceptedAnswers: ["e", "d", "c", "b", "a"], maxGroups: 3 };
		expect(feedbackForMathsExpression(five, answer("a"), correctCheck, []).acceptedAnswers).toEqual(["e", "d", "c", "b", "a"]);
	});

	it("gives what the caller completes into a valid feedback payload with the version's explanation", () => {
		const feedback = { ...feedbackForMathsExpression(content, answer("2x+2"), correctCheck, [firstGroup]), explanation: "Expand it." };
		expect(mathsExpressionFeedbackSchema.parse(feedback)).toEqual({
			type: "io.github.m-messer.engageed.maths-expression",
			verdict: "correct",
			explanation: "Expand it.",
			acceptedAnswers: ["2x+2", "2(x+1)"],
			checkFailed: false,
		});
	});
});
