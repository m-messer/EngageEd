import { describe, expect, it } from "vitest";
import {
	answerSchema,
	type AnswerEvaluation,
	type AnswerGroup,
	feedbackFor,
	QUESTION_TYPES,
	questionFeedbackSchema,
	questionInputSchema,
	questionResultsSchema,
	questionSchema,
	studentQuestionSchema,
	summariseResponses,
} from "../../../src/questions/index.js";
import { feedbackForStack, summariseStack, type StackContent } from "../../../src/questions/legacy-stack-members.js";

// Acceptance tests for F12 "maths input", slice 10 (stack-api): the STACK
// type joins the question-type registry. Each union knows `stack`, and
// `summariseResponses` and `feedbackFor` dispatch a STACK question to its own
// summariser and feedbacker, which read the stored checks and the groups
// (ADR-013) and give the teacher answer alone as the accepted answers.
//
// Until the type is in the unions, its question, answers and entries are cast
// past them, so this file type-checks before and after.

const QUESTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const COLLECTION_ID = "0d4f6a2b-3c5d-4e6f-9a0b-1c2d3e4f5a6b";
const SESSION_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const FIRST_GROUP_ID = "6f1c8d3a-1b2c-4d5e-8f90-1234567890ab";
const SECOND_GROUP_ID = "7a2d9e4b-2c3d-4e6f-9a01-234567890abc";
const CREATED_AT = "2026-12-05T09:00:00.000Z";

const content: StackContent = { teacherAnswer: "(x-1)(x+1)", answerTest: "FacForm", maxGroups: 10 };

/** The STACK question, cast past the registry's unions while they lack the type. */
const question = { type: "stack", content } as unknown as Parameters<typeof summariseResponses>[0];

const groups: AnswerGroup[] = [
	{ id: FIRST_GROUP_ID, position: 0, canonical: "(x-1)(x+1)", correct: true },
	{ id: SECOND_GROUP_ID, position: 1, canonical: "x^2-1", correct: false },
];

const answer = (latex: string) => ({ type: "stack", latex });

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
	type: "stack",
	position: 0,
	prompt: "Factorise $x^2-1$.",
	content,
	explanation: "A difference of two squares.",
	revealOnClose: false,
	hasResponses: false,
	inUse: false,
	createdAt: CREATED_AT,
	updatedAt: CREATED_AT,
};

describe("the question-type registry with STACK", () => {
	it("lists stack among the question types", () => {
		expect(QUESTION_TYPES).toContain("stack");
	});

	it("reads a stored STACK question, with maxGroups 10 when the stored content leaves it out", () => {
		expect(questionSchema.parse(storedQuestion)).toEqual(storedQuestion);
		const { maxGroups: _left, ...withoutMaxGroups } = content;
		expect(questionSchema.parse({ ...storedQuestion, content: withoutMaxGroups }).content).toEqual(content);
	});

	it("takes a STACK question as the instructor sends it, with each of the four answer tests", () => {
		for (const answerTest of ["AlgEquiv", "EqualComAss", "FacForm", "Expanded"]) {
			const input = { type: "stack", prompt: "Factorise", content: { teacherAnswer: " (x-1)(x+1) ", answerTest, maxGroups: 5 } };
			expect(questionInputSchema.parse(input)).toEqual({
				...input,
				content: { teacherAnswer: "(x-1)(x+1)", answerTest, maxGroups: 5 },
			});
		}
	});

	it("refuses a STACK question with no teacher answer, an answer test STACK has that EngageEd does not offer, or a bad maxGroups", () => {
		const input = { type: "stack", prompt: "Factorise", content: { teacherAnswer: "x", answerTest: "AlgEquiv" } };
		expect(questionInputSchema.safeParse(input).success).toBe(true);
		expect(questionInputSchema.safeParse({ ...input, content: { answerTest: "AlgEquiv" } }).success).toBe(false);
		expect(questionInputSchema.safeParse({ ...input, content: { teacherAnswer: "   ", answerTest: "AlgEquiv" } }).success).toBe(false);
		expect(questionInputSchema.safeParse({ ...input, content: { teacherAnswer: "x", answerTest: "NumRelative" } }).success).toBe(false);
		expect(questionInputSchema.safeParse({ ...input, content: { teacherAnswer: "x" } }).success).toBe(false);
		expect(
			questionInputSchema.safeParse({ ...input, content: { teacherAnswer: "x", answerTest: "AlgEquiv", maxGroups: 0 } }).success,
		).toBe(false);
	});

	it("does not read a STACK body as a maths expression one, or the other way round", () => {
		expect(
			questionInputSchema.safeParse({ type: "stack", prompt: "Q", content: { teacherAnswer: "x", answerTest: "AlgEquiv" } }).success,
		).toBe(true);
		expect(
			questionInputSchema.safeParse({ type: "stack", prompt: "Q", content: { acceptedAnswers: ["x"] } }).success,
		).toBe(false);
		expect(
			questionInputSchema.safeParse({ type: "mathsExpression", prompt: "Q", content: { teacherAnswer: "x", answerTest: "AlgEquiv" } })
				.success,
		).toBe(false);
	});

	it("shows a student the prompt and empty content, never the teacher answer or the answer test", () => {
		const parsed = studentQuestionSchema.parse({ id: QUESTION_ID, type: "stack", prompt: "Factorise", content: {} });
		expect(parsed).toEqual({ id: QUESTION_ID, type: "stack", prompt: "Factorise", content: {} });
		expect(studentQuestionSchema.safeParse({ id: QUESTION_ID, type: "stack", prompt: "Factorise", content }).success).toBe(false);
	});

	it("takes a STACK answer as LaTeX and refuses one that is too long, has control characters or carries more", () => {
		expect(answerSchema.parse({ type: "stack", latex: " (x-1)(x+1) " })).toEqual({ type: "stack", latex: "(x-1)(x+1)" });
		expect(answerSchema.safeParse({ type: "stack", latex: "x".repeat(500) }).success).toBe(true);
		expect(answerSchema.safeParse({ type: "stack", latex: "x".repeat(501) }).success).toBe(false);
		expect(answerSchema.safeParse({ type: "stack", latex: "x\u0007" }).success).toBe(false);
		expect(answerSchema.safeParse({ type: "stack", latex: "x‮" }).success).toBe(false);
		expect(answerSchema.safeParse({ type: "stack", latex: "x", correct: true }).success).toBe(false);
	});

	it("knows STACK results and feedback", () => {
		const results = {
			sessionId: SESSION_ID,
			questionId: QUESTION_ID,
			version: 3,
			responseCount: 1,
			type: "stack",
			groups: [{ id: FIRST_GROUP_ID, latex: "(x-1)(x+1)", count: 1, correct: true }],
			otherCount: 0,
			checkingCount: 0,
			uncheckedCount: 0,
		};
		expect(questionResultsSchema.parse(results)).toEqual(results);
		const feedback = {
			type: "stack",
			verdict: "checking",
			explanation: "",
			acceptedAnswers: ["(x-1)(x+1)"],
			checkFailed: false,
		};
		expect(questionFeedbackSchema.parse(feedback)).toEqual(feedback);
	});
});

describe("summariseResponses for a STACK question", () => {
	it("dispatches to summariseStack and counts every answer of the type as a response", () => {
		const entries = [
			entry("(x-1)(x+1)", inGroup(FIRST_GROUP_ID, true)),
			entry("(x+1)(x-1)", inGroup(FIRST_GROUP_ID, true)),
			entry("x^2-1", inGroup(SECOND_GROUP_ID, false)),
			entry("(x-1)^2", inGroup(null, false)),
			entry("y", null),
			entry("z", { status: "failed", reason: "rejected" }),
		];

		const summary = summariseResponses(question, entries, groups);

		expect(summary).toEqual({
			...summariseStack(content, entries as never, groups),
			responseCount: 6,
		});
		expect(summary).toEqual({
			type: "stack",
			responseCount: 6,
			groups: [
				{ id: FIRST_GROUP_ID, latex: "(x-1)(x+1)", count: 2, correct: true },
				{ id: SECOND_GROUP_ID, latex: "x^2-1", count: 1, correct: false },
			],
			otherCount: 1,
			checkingCount: 1,
			uncheckedCount: 1,
		});
	});

	it("leaves a maths expression or multiple-choice answer out of a STACK question's tally", () => {
		const strayMaths = { answer: { type: "mathsExpression", latex: "x^2-1" }, evaluation: null } as unknown as Entry;
		const strayMcq = { answer: { type: "mcq", optionIds: [FIRST_GROUP_ID] }, evaluation: null } as Entry;

		const summary = summariseResponses(question, [strayMaths, strayMcq, entry("(x-1)(x+1)", inGroup(FIRST_GROUP_ID, true))], groups);

		expect(summary).toMatchObject({ type: "stack", responseCount: 1, checkingCount: 0 });
	});

	it("gives what the caller completes into a valid results payload", () => {
		const results = questionResultsSchema.parse({
			sessionId: SESSION_ID,
			questionId: QUESTION_ID,
			version: 0,
			...summariseResponses(question, [entry("y", null)], groups),
		});
		expect(results).toMatchObject({ type: "stack", responseCount: 1, checkingCount: 1 });
	});
});

describe("feedbackFor a STACK question", () => {
	const ask = (latex: string | null, evaluation: AnswerEvaluation | null) =>
		feedbackFor(question, (latex === null ? null : answer(latex)) as Parameters<typeof feedbackFor>[1], evaluation, groups);

	it("dispatches to feedbackForStack", () => {
		const evaluation = inGroup(FIRST_GROUP_ID, true);
		expect(ask("(x-1)(x+1)", evaluation)).toEqual(feedbackForStack(content, answer("(x-1)(x+1)") as never, evaluation, groups));
	});

	it("gives checking, could not check, correct, incorrect and unanswered from the stored check, with the teacher answer alone", () => {
		expect(ask("y", null)).toEqual({
			type: "stack",
			verdict: "checking",
			checkFailed: false,
			acceptedAnswers: ["(x-1)(x+1)"],
		});
		expect(ask("y", { status: "failed", reason: "unavailable" })).toEqual({
			type: "stack",
			verdict: "ungraded",
			checkFailed: true,
			acceptedAnswers: ["(x-1)(x+1)"],
		});
		expect(ask("(x+1)(x-1)", inGroup(FIRST_GROUP_ID, true)).verdict).toBe("correct");
		expect(ask("x^2-1", inGroup(SECOND_GROUP_ID, false)).verdict).toBe("incorrect");
		expect(ask(null, null)).toMatchObject({ verdict: "unanswered", checkFailed: false, acceptedAnswers: ["(x-1)(x+1)"] });
	});

	it("never gives the answer test away", () => {
		expect(JSON.stringify(ask("x^2-1", inGroup(SECOND_GROUP_ID, false)))).not.toContain("FacForm");
	});

	it("counts a maths expression answer to a STACK question as no answer", () => {
		const stray = { type: "mathsExpression", latex: "(x-1)(x+1)" } as Parameters<typeof feedbackFor>[1];
		expect(feedbackFor(question, stray, inGroup(FIRST_GROUP_ID, true), groups)).toMatchObject({
			type: "stack",
			verdict: "unanswered",
		});
	});

	it("gives what the caller completes into a valid feedback payload", () => {
		const feedback = questionFeedbackSchema.parse({ ...ask("y", null), explanation: "A difference of two squares." });
		expect(feedback).toMatchObject({ type: "stack", verdict: "checking", explanation: "A difference of two squares." });
	});
});
