import { describe, expect, it } from "vitest";
import {
	MCQ_MAX_OPTIONS,
	mcqAnswerSchema,
	mcqContentInputSchema,
	mcqContentSchema,
	mcqResultsSchema,
	mcqStudentContentSchema,
	mcqStudentQuestionSchema,
	summariseMcq,
	type McqAnswer,
	type McqContent,
} from "../../../src/questions/mcq.js";

const firstMessage = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
	result.error?.issues[0]?.message;

const A = "6f1c8d3a-1b2c-4d5e-8f90-1234567890ab";
const B = "0d4f6a2b-3c5d-4e6f-9a0b-1c2d3e4f5a6b";
const C = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const UNKNOWN = "9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f";
const SESSION_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";

const content: McqContent = {
	allowMultiple: false,
	options: [
		{ id: A, text: "A", correct: true },
		{ id: B, text: "B", correct: false },
		{ id: C, text: "C", correct: false },
	],
};

const answer = (...optionIds: string[]): McqAnswer => ({ type: "mcq", optionIds });

describe("allowMultiple", () => {
	it("defaults to false in stored content, so rows saved before it existed still parse", () => {
		const { allowMultiple: _, ...withoutFlag } = content;
		expect(mcqContentSchema.parse(withoutFlag).allowMultiple).toBe(false);
		expect(mcqContentSchema.parse({ ...content, allowMultiple: true }).allowMultiple).toBe(true);
	});

	it("is optional in the instructor's input, where leaving it out means single choice", () => {
		const options = [
			{ text: "A", correct: true },
			{ text: "B", correct: false },
		];
		expect(mcqContentInputSchema.parse({ options })).not.toHaveProperty("allowMultiple");
		expect(mcqContentInputSchema.parse({ options, allowMultiple: false }).allowMultiple).toBe(false);
		expect(mcqContentInputSchema.parse({ options, allowMultiple: true }).allowMultiple).toBe(true);
		expect(mcqContentInputSchema.safeParse({ options, allowMultiple: "yes" }).success).toBe(false);
	});
});

describe("mcqStudentContentSchema", () => {
	it("never carries which options are correct", () => {
		const parsed = mcqStudentContentSchema.parse(content);
		expect(parsed).toEqual({
			allowMultiple: false,
			options: [
				{ id: A, text: "A" },
				{ id: B, text: "B" },
				{ id: C, text: "C" },
			],
		});
	});

	it("is the content of the student view of a question", () => {
		const question = mcqStudentQuestionSchema.parse({ id: SESSION_ID, prompt: "Q", type: "mcq", content });
		expect(question).toEqual({ id: SESSION_ID, prompt: "Q", type: "mcq", content: mcqStudentContentSchema.parse(content) });
		expect(JSON.stringify(question)).not.toContain("correct");
	});
});

describe("mcqAnswerSchema", () => {
	it("accepts one or more option ids and lower-cases them", () => {
		expect(mcqAnswerSchema.parse({ type: "mcq", optionIds: [A.toUpperCase()] })).toEqual(answer(A));
		expect(mcqAnswerSchema.parse({ type: "mcq", optionIds: [A, B] })).toEqual(answer(A, B));
	});

	it("refuses an empty selection", () => {
		expect(firstMessage(mcqAnswerSchema.safeParse({ type: "mcq", optionIds: [] }))).toBe("You must choose an option.");
		expect(firstMessage(mcqAnswerSchema.safeParse({ type: "mcq" }))).toBe("You must choose an option.");
	});

	it("refuses an option chosen twice, in any letter case", () => {
		expect(firstMessage(mcqAnswerSchema.safeParse({ type: "mcq", optionIds: [A, A.toUpperCase()] }))).toBe(
			"Each option can be chosen only once.",
		);
	});

	it("refuses more ids than a question can have options, non-UUIDs and extra keys", () => {
		const tooMany = Array.from({ length: MCQ_MAX_OPTIONS + 1 }, () => crypto.randomUUID());
		expect(firstMessage(mcqAnswerSchema.safeParse({ type: "mcq", optionIds: tooMany }))).toBe(
			`You can choose at most ${MCQ_MAX_OPTIONS} options.`,
		);
		expect(mcqAnswerSchema.safeParse({ type: "mcq", optionIds: ["a"] }).success).toBe(false);
		expect(mcqAnswerSchema.safeParse({ type: "mcq", optionIds: [A], correct: true }).success).toBe(false);
	});
});

describe("mcqResultsSchema", () => {
	it("carries the shared results fields and a count per option", () => {
		const results = {
			sessionId: SESSION_ID,
			questionId: A,
			version: 3,
			responseCount: 2,
			type: "mcq",
			options: [{ optionId: A, count: 2 }],
		};
		expect(mcqResultsSchema.parse(results)).toEqual(results);
		expect(mcqResultsSchema.safeParse({ ...results, version: -1 }).success).toBe(false);
		expect(mcqResultsSchema.safeParse({ ...results, responseCount: 1.5 }).success).toBe(false);
		expect(mcqResultsSchema.safeParse({ ...results, options: [{ optionId: A, count: -1 }] }).success).toBe(false);
	});
});

describe("summariseMcq", () => {
	it("counts every option in display order, zero included", () => {
		expect(summariseMcq(content, [answer(B), answer(B), answer(A)])).toEqual({
			type: "mcq",
			options: [
				{ optionId: A, count: 1 },
				{ optionId: B, count: 2 },
				{ optionId: C, count: 0 },
			],
		});
	});

	it("counts every option of a multiple selection", () => {
		expect(summariseMcq({ ...content, allowMultiple: true }, [answer(A, C), answer(C)]).options).toEqual([
			{ optionId: A, count: 1 },
			{ optionId: B, count: 0 },
			{ optionId: C, count: 2 },
		]);
	});

	it("ignores option ids the question does not have, and counts an id repeated in one answer once", () => {
		expect(summariseMcq(content, [answer(UNKNOWN), answer(A, A)]).options).toEqual([
			{ optionId: A, count: 1 },
			{ optionId: B, count: 0 },
			{ optionId: C, count: 0 },
		]);
	});

	it("counts nothing without answers", () => {
		expect(summariseMcq(content, []).options.map((option) => option.count)).toEqual([0, 0, 0]);
	});
});
