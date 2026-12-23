import { describe, expect, it } from "vitest";
import type { AnswerEvaluation, AnswerGroup } from "@engageed/plugin-sdk";
import {
	feedbackForStack,
	STACK_ANSWER_TESTS,
	stackAnswerSchema,
	stackContentInputSchema,
	stackContentSchema,
	stackFeedbackSchema,
	stackResultsSchema,
	stackStudentContentSchema,
	stackStudentQuestionSchema,
	summariseStack,
	type StackAnswer,
	type StackContent,
	type StackEntry,
} from "../../src/schemas.js";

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
		expect(stackAnswerSchema.parse({ type: "io.github.m-messer.engageed.stack", latex: "x" })).toEqual({ type: "io.github.m-messer.engageed.stack", latex: "x" });
		expect(stackAnswerSchema.safeParse({ type: "io.github.m-messer.engageed.stack", latex: "x", extra: 1 }).success).toBe(false);
		expect(stackAnswerSchema.safeParse({ type: "io.github.m-messer.engageed.maths-expression", latex: "x" }).success).toBe(false);
	});
});

describe("stackResultsSchema and stackFeedbackSchema", () => {
	it("share the grouped shapes of the maths expression type", () => {
		const results = {
			sessionId: SESSION_ID,
			questionId: QUESTION_ID,
			version: 0,
			responseCount: 0,
			type: "io.github.m-messer.engageed.stack",
			groups: [],
			otherCount: 0,
			checkingCount: 0,
			uncheckedCount: 0,
		};
		expect(stackResultsSchema.parse(results)).toEqual(results);
		const feedback = { type: "io.github.m-messer.engageed.stack", verdict: "ungraded", explanation: "", acceptedAnswers: ["x"], checkFailed: true };
		expect(stackFeedbackSchema.parse(feedback)).toEqual(feedback);
	});
});

describe("stackStudentQuestionSchema", () => {
	it("is a prompt with empty content, and refuses a question that carries the teacher answer or the answer test", () => {
		const studentQuestion = { id: QUESTION_ID, prompt: "Factorise", type: "io.github.m-messer.engageed.stack", content: {} };
		expect(stackStudentQuestionSchema.parse(studentQuestion)).toEqual(studentQuestion);
		const leaking = { ...studentQuestion, content: { teacherAnswer: "(x+1)^2", answerTest: "FacForm", maxGroups: 10 } };
		expect(stackStudentQuestionSchema.safeParse(leaking).success).toBe(false);
		expect(stackStudentQuestionSchema.safeParse({ ...studentQuestion, content: { answerTest: "FacForm" } }).success).toBe(false);
	});
});

const FIRST_GROUP_ID = "0d4f6a2b-3c5d-4e6f-9a0b-1c2d3e4f5a6b";
const SECOND_GROUP_ID = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const THIRD_GROUP_ID = "3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f";
const UNKNOWN_GROUP_ID = "4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f8a";

const content: StackContent = { teacherAnswer: "(x+1)^2", answerTest: "FacForm", maxGroups: 10 };

const firstGroup: AnswerGroup = { id: FIRST_GROUP_ID, position: 0, canonical: "(x+1)^2", correct: true };
const secondGroup: AnswerGroup = { id: SECOND_GROUP_ID, position: 1, canonical: "x^2+2x+1", correct: false };
const thirdGroup: AnswerGroup = { id: THIRD_GROUP_ID, position: 2, canonical: "(x-1)^2", correct: false };

function answer(latex: string): StackAnswer {
	return { type: "io.github.m-messer.engageed.stack", latex };
}

function inGroup(groupId: string | null, correct = false): AnswerEvaluation {
	return { status: "evaluated", correct, groupId, canonical: null };
}

function entry(evaluation: AnswerEvaluation | null, latex = "x"): StackEntry {
	return { answer: answer(latex), evaluation };
}

describe("summariseStack", () => {
	it("lists every group given with a count of zero when nobody has answered", () => {
		expect(summariseStack(content, [], [firstGroup, secondGroup])).toEqual({
			type: "io.github.m-messer.engageed.stack",
			groups: [
				{ id: FIRST_GROUP_ID, latex: "(x+1)^2", count: 0, correct: true },
				{ id: SECOND_GROUP_ID, latex: "x^2+2x+1", count: 0, correct: false },
			],
			otherCount: 0,
			checkingCount: 0,
			uncheckedCount: 0,
		});
		expect(summariseStack(content, [], [])).toEqual({ type: "io.github.m-messer.engageed.stack", groups: [], otherCount: 0, checkingCount: 0, uncheckedCount: 0 });
	});

	it("counts each answer in exactly one place: checking, could not check, its group or Other", () => {
		const entries = [
			entry(null),
			entry(null),
			entry({ status: "failed", reason: "timeout" }),
			entry({ status: "failed", reason: "unavailable" }),
			entry({ status: "failed", reason: "rejected" }),
			entry(inGroup(FIRST_GROUP_ID, true)),
			entry(inGroup(SECOND_GROUP_ID)),
			entry(inGroup(SECOND_GROUP_ID)),
			entry(inGroup(null)),
			entry(inGroup(UNKNOWN_GROUP_ID, true)),
		];
		const summary = summariseStack(content, entries, [firstGroup, secondGroup, thirdGroup]);
		expect(summary).toEqual({
			type: "io.github.m-messer.engageed.stack",
			groups: [
				{ id: SECOND_GROUP_ID, latex: "x^2+2x+1", count: 2, correct: false },
				{ id: FIRST_GROUP_ID, latex: "(x+1)^2", count: 1, correct: true },
				{ id: THIRD_GROUP_ID, latex: "(x-1)^2", count: 0, correct: false },
			],
			otherCount: 2,
			checkingCount: 2,
			uncheckedCount: 3,
		});
		const inGroups = summary.groups.reduce((total, group) => total + group.count, 0);
		expect(inGroups + summary.otherCount + summary.checkingCount + summary.uncheckedCount).toBe(entries.length);
	});

	it("counts every checked answer as Other when the question has no groups", () => {
		const summary = summariseStack(content, [entry(inGroup(FIRST_GROUP_ID, true)), entry(inGroup(null))], []);
		expect(summary).toEqual({ type: "io.github.m-messer.engageed.stack", groups: [], otherCount: 2, checkingCount: 0, uncheckedCount: 0 });
	});

	it("orders the groups by count, highest first, then by position, whatever order they are given in", () => {
		const entries = [entry(inGroup(THIRD_GROUP_ID)), entry(inGroup(SECOND_GROUP_ID))];
		const summary = summariseStack(content, entries, [thirdGroup, secondGroup, firstGroup]);
		expect(summary.groups.map((group) => group.id)).toEqual([SECOND_GROUP_ID, THIRD_GROUP_ID, FIRST_GROUP_ID]);
	});

	it("takes each group's maths and correctness from the group, not from the answers' checks", () => {
		const readBack: AnswerEvaluation = { status: "evaluated", correct: false, groupId: FIRST_GROUP_ID, canonical: "\\left(1+x\\right)^2" };
		const summary = summariseStack(content, [entry(readBack, "(1+x)^2")], [firstGroup]);
		expect(summary.groups).toEqual([{ id: FIRST_GROUP_ID, latex: "(x+1)^2", count: 1, correct: true }]);
	});

	it("lists every group, however few the question shows at first", () => {
		const summary = summariseStack({ ...content, maxGroups: 1 }, [entry(inGroup(THIRD_GROUP_ID))], [firstGroup, secondGroup, thirdGroup]);
		expect(summary.groups).toHaveLength(3);
		expect(summary.otherCount).toBe(0);
	});

	it("gives what the caller completes into a valid results payload", () => {
		const summary = summariseStack(content, [entry(inGroup(FIRST_GROUP_ID, true)), entry(null)], [firstGroup]);
		const results = { sessionId: SESSION_ID, questionId: QUESTION_ID, version: 1, responseCount: 2, ...summary };
		expect(stackResultsSchema.parse(results)).toEqual(results);
	});
});

describe("feedbackForStack", () => {
	const correctCheck = inGroup(FIRST_GROUP_ID, true);

	it("gives unanswered without an answer, even when a check is passed", () => {
		const unanswered = { type: "io.github.m-messer.engageed.stack", verdict: "unanswered", acceptedAnswers: ["(x+1)^2"], checkFailed: false };
		expect(feedbackForStack(content, null, null, [])).toEqual(unanswered);
		expect(feedbackForStack(content, null, correctCheck, [firstGroup])).toEqual(unanswered);
		expect(feedbackForStack(content, null, { status: "failed", reason: "rejected" }, [])).toEqual(unanswered);
	});

	it("gives checking for an answer not checked yet", () => {
		expect(feedbackForStack(content, answer("(1+x)^2"), null, [firstGroup])).toEqual({
			type: "io.github.m-messer.engageed.stack",
			verdict: "checking",
			acceptedAnswers: ["(x+1)^2"],
			checkFailed: false,
		});
	});

	it("gives no verdict and says the check failed, for any reason", () => {
		for (const reason of ["timeout", "unavailable", "rejected"] as const) {
			expect(feedbackForStack(content, answer("(1+x)^2"), { status: "failed", reason }, [firstGroup])).toEqual({
				type: "io.github.m-messer.engageed.stack",
				verdict: "ungraded",
				acceptedAnswers: ["(x+1)^2"],
				checkFailed: true,
			});
		}
	});

	it("gives correct or incorrect from the stored check, whether or not the answer is in a group", () => {
		expect(feedbackForStack(content, answer("(1+x)^2"), correctCheck, [firstGroup])).toEqual({
			type: "io.github.m-messer.engageed.stack",
			verdict: "correct",
			acceptedAnswers: ["(x+1)^2"],
			checkFailed: false,
		});
		expect(feedbackForStack(content, answer("x^2+2x+1"), inGroup(SECOND_GROUP_ID, false), [firstGroup, secondGroup])).toEqual({
			type: "io.github.m-messer.engageed.stack",
			verdict: "incorrect",
			acceptedAnswers: ["(x+1)^2"],
			checkFailed: false,
		});
		expect(feedbackForStack(content, answer("(x+1)(x+1)"), inGroup(null, true), []).verdict).toBe("correct");
		expect(feedbackForStack(content, answer("y"), inGroup(null, false), []).verdict).toBe("incorrect");
	});

	it("is not changed by the groups", () => {
		const contradicting: AnswerGroup = { ...firstGroup, correct: false };
		const withoutGroups = feedbackForStack(content, answer("(x+1)^2"), correctCheck, []);
		expect(feedbackForStack(content, answer("(x+1)^2"), correctCheck, [contradicting])).toEqual(withoutGroups);
		expect(withoutGroups.verdict).toBe("correct");
	});

	it("shows the teacher answer alone, whatever the answer test", () => {
		for (const answerTest of STACK_ANSWER_TESTS) {
			const feedback = feedbackForStack({ ...content, answerTest }, answer("x"), inGroup(null, false), []);
			expect(feedback.acceptedAnswers).toEqual(["(x+1)^2"]);
			expect(Object.keys(feedback).sort()).toEqual(["acceptedAnswers", "checkFailed", "type", "verdict"]);
		}
	});

	it("gives what the caller completes into a valid feedback payload with the version's explanation", () => {
		const feedback = { ...feedbackForStack(content, answer("(x+1)^2"), correctCheck, [firstGroup]), explanation: "Spot the square." };
		expect(stackFeedbackSchema.parse(feedback)).toEqual({
			type: "io.github.m-messer.engageed.stack",
			verdict: "correct",
			explanation: "Spot the square.",
			acceptedAnswers: ["(x+1)^2"],
			checkFailed: false,
		});
	});
});
