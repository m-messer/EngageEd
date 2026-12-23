import { describe, expect, it } from "vitest";
import {
	MCQ_MAX_OPTIONS,
	feedbackForMcq,
	mcqAnswerSchema,
	mcqContentInputSchema,
	mcqContentSchema,
	mcqFeedbackSchema,
	mcqResultsSchema,
	mcqStudentContentSchema,
	mcqStudentQuestionSchema,
	summariseMcq,
	type McqAnswer,
	type McqContent,
} from "../../src/schemas.js";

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

const answer = (...optionIds: string[]): McqAnswer => ({ type: "io.github.m-messer.engageed.mcq", optionIds });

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

// Moved from the shared package's question request spec when its request
// schema became an envelope (ADR-015): the options are the plugin's to check.
describe("mcqContentInputSchema", () => {
	const inputOptions = (count: number) =>
		Array.from({ length: count }, (_, index) => ({ text: `Option ${index + 1}`, correct: index === 0 }));

	it("accepts 2 and 10 options and refuses 1 and 11", () => {
		for (const count of [2, 10]) {
			expect(mcqContentInputSchema.safeParse({ options: inputOptions(count) }).success).toBe(true);
		}
		expect(firstMessage(mcqContentInputSchema.safeParse({ options: inputOptions(1) }))).toBe(
			"A multiple-choice question needs at least 2 options.",
		);
		expect(firstMessage(mcqContentInputSchema.safeParse({ options: inputOptions(11) }))).toBe(
			"A multiple-choice question can have at most 10 options.",
		);
	});

	it("lower-cases option ids and treats two spellings of one id as a duplicate", () => {
		const parsed = mcqContentInputSchema.parse({
			options: [
				{ id: A.toUpperCase(), text: "A", correct: true },
				{ text: "B", correct: false },
			],
		});
		expect(parsed.options[0].id).toBe(A);

		const duplicate = mcqContentInputSchema.safeParse({
			options: [
				{ id: A, text: "A", correct: true },
				{ id: A.toUpperCase(), text: "B", correct: false },
			],
		});
		expect(firstMessage(duplicate)).toBe("Each option can appear only once.");
	});

	it("refuses an option id that is not a UUID, in its own words", () => {
		const result = mcqContentInputSchema.safeParse({
			options: [
				{ id: "nope", text: "A", correct: true },
				{ text: "B", correct: false },
			],
		});
		expect(firstMessage(result)).toBe("Each id must be a valid UUID.");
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
		const question = mcqStudentQuestionSchema.parse({ id: SESSION_ID, prompt: "Q", type: "io.github.m-messer.engageed.mcq", content });
		expect(question).toEqual({ id: SESSION_ID, prompt: "Q", type: "io.github.m-messer.engageed.mcq", content: mcqStudentContentSchema.parse(content) });
		expect(JSON.stringify(question)).not.toContain("correct");
	});
});

describe("mcqAnswerSchema", () => {
	it("accepts one or more option ids and lower-cases them", () => {
		expect(mcqAnswerSchema.parse({ type: "io.github.m-messer.engageed.mcq", optionIds: [A.toUpperCase()] })).toEqual(answer(A));
		expect(mcqAnswerSchema.parse({ type: "io.github.m-messer.engageed.mcq", optionIds: [A, B] })).toEqual(answer(A, B));
	});

	it("refuses an empty selection", () => {
		expect(firstMessage(mcqAnswerSchema.safeParse({ type: "io.github.m-messer.engageed.mcq", optionIds: [] }))).toBe("You must choose an option.");
		expect(firstMessage(mcqAnswerSchema.safeParse({ type: "io.github.m-messer.engageed.mcq" }))).toBe("You must choose an option.");
	});

	it("refuses an option chosen twice, in any letter case", () => {
		expect(firstMessage(mcqAnswerSchema.safeParse({ type: "io.github.m-messer.engageed.mcq", optionIds: [A, A.toUpperCase()] }))).toBe(
			"Each option can be chosen only once.",
		);
	});

	it("refuses more ids than a question can have options, non-UUIDs and extra keys", () => {
		const tooMany = Array.from({ length: MCQ_MAX_OPTIONS + 1 }, () => crypto.randomUUID());
		expect(firstMessage(mcqAnswerSchema.safeParse({ type: "io.github.m-messer.engageed.mcq", optionIds: tooMany }))).toBe(
			`You can choose at most ${MCQ_MAX_OPTIONS} options.`,
		);
		expect(mcqAnswerSchema.safeParse({ type: "io.github.m-messer.engageed.mcq", optionIds: ["a"] }).success).toBe(false);
		expect(mcqAnswerSchema.safeParse({ type: "io.github.m-messer.engageed.mcq", optionIds: [A], correct: true }).success).toBe(false);
	});
});

describe("mcqResultsSchema", () => {
	it("carries the shared results fields and a count per option", () => {
		const results = {
			sessionId: SESSION_ID,
			questionId: A,
			version: 3,
			responseCount: 2,
			type: "io.github.m-messer.engageed.mcq",
			options: [{ optionId: A, count: 2 }],
		};
		expect(mcqResultsSchema.parse(results)).toEqual(results);
		expect(mcqResultsSchema.safeParse({ ...results, version: -1 }).success).toBe(false);
		expect(mcqResultsSchema.safeParse({ ...results, responseCount: 1.5 }).success).toBe(false);
		expect(mcqResultsSchema.safeParse({ ...results, options: [{ optionId: A, count: -1 }] }).success).toBe(false);
	});
});

describe("summariseMcq", () => {
	/** An answer as the registry passes it: multiple choice has no checker, so no evaluation. */
	const unchecked = (given: McqAnswer) => ({ answer: given, evaluation: null });

	it("counts every option in display order, zero included", () => {
		expect(summariseMcq(content, [answer(B), answer(B), answer(A)].map(unchecked))).toEqual({
			type: "io.github.m-messer.engageed.mcq",
			options: [
				{ optionId: A, count: 1 },
				{ optionId: B, count: 2 },
				{ optionId: C, count: 0 },
			],
		});
	});

	it("counts every option of a multiple selection", () => {
		expect(summariseMcq({ ...content, allowMultiple: true }, [answer(A, C), answer(C)].map(unchecked)).options).toEqual([
			{ optionId: A, count: 1 },
			{ optionId: B, count: 0 },
			{ optionId: C, count: 2 },
		]);
	});

	it("ignores option ids the question does not have, and counts an id repeated in one answer once", () => {
		expect(summariseMcq(content, [answer(UNKNOWN), answer(A, A)].map(unchecked)).options).toEqual([
			{ optionId: A, count: 1 },
			{ optionId: B, count: 0 },
			{ optionId: C, count: 0 },
		]);
	});

	it("counts nothing without answers", () => {
		expect(summariseMcq(content, []).options.map((option) => option.count)).toEqual([0, 0, 0]);
	});
});

describe("mcqFeedbackSchema", () => {
	const feedback = { type: "io.github.m-messer.engageed.mcq", verdict: "partlyCorrect", explanation: "Because.", correctOptionIds: [A, C] };

	it("carries the verdict, the explanation and the correct option ids", () => {
		expect(mcqFeedbackSchema.parse(feedback)).toEqual(feedback);
		expect(mcqFeedbackSchema.parse({ ...feedback, verdict: "ungraded", explanation: "", correctOptionIds: [] })).toEqual({
			...feedback,
			verdict: "ungraded",
			explanation: "",
			correctOptionIds: [],
		});
	});

	it("refuses an unknown verdict, a missing explanation and an id that is not a UUID", () => {
		expect(mcqFeedbackSchema.safeParse({ ...feedback, verdict: "wrong" }).success).toBe(false);
		const { explanation: _, ...withoutExplanation } = feedback;
		expect(mcqFeedbackSchema.safeParse(withoutExplanation).success).toBe(false);
		expect(mcqFeedbackSchema.safeParse({ ...feedback, correctOptionIds: ["a"] }).success).toBe(false);
		expect(mcqFeedbackSchema.safeParse({ ...feedback, type: "essay" }).success).toBe(false);
	});
});

describe("feedbackForMcq", () => {
	const single = content;
	const multiple: McqContent = {
		allowMultiple: true,
		options: [
			{ id: A, text: "A", correct: true },
			{ id: B, text: "B", correct: false },
			{ id: C, text: "C", correct: true },
		],
	};
	const poll: McqContent = {
		allowMultiple: false,
		options: [
			{ id: A, text: "A", correct: false },
			{ id: B, text: "B", correct: false },
		],
	};

	const verdict = (question: McqContent, given: McqAnswer | null) => feedbackForMcq(question, given).verdict;

	it("gives the type, the verdict and the correct option ids, and no explanation", () => {
		expect(feedbackForMcq(single, answer(A))).toEqual({ type: "io.github.m-messer.engageed.mcq", verdict: "correct", correctOptionIds: [A] });
	});

	it("lists the correct options in display order, whatever the answer", () => {
		expect(feedbackForMcq(multiple, answer(C, A)).correctOptionIds).toEqual([A, C]);
		expect(feedbackForMcq(multiple, answer(B)).correctOptionIds).toEqual([A, C]);
		expect(feedbackForMcq(multiple, null).correctOptionIds).toEqual([A, C]);
		const reversed: McqContent = { ...multiple, options: [...multiple.options].reverse() };
		expect(feedbackForMcq(reversed, answer(A)).correctOptionIds).toEqual([C, A]);
	});

	it("is what the feedback schema carries once the explanation is added", () => {
		const feedback = { ...feedbackForMcq(multiple, answer(A)), explanation: "" };
		expect(mcqFeedbackSchema.parse(feedback)).toEqual(feedback);
	});

	describe("single choice", () => {
		it("is correct when the chosen option is correct", () => {
			expect(verdict(single, answer(A))).toBe("correct");
		});

		it("is incorrect when the chosen option is not correct", () => {
			expect(verdict(single, answer(B))).toBe("incorrect");
			expect(verdict(single, answer(C))).toBe("incorrect");
		});

		it("is correct when any of several correct options is chosen", () => {
			const twoCorrect: McqContent = { ...multiple, allowMultiple: false };
			expect(verdict(twoCorrect, answer(A))).toBe("correct");
			expect(verdict(twoCorrect, answer(C))).toBe("correct");
			expect(verdict(twoCorrect, answer(B))).toBe("incorrect");
		});

		it("is incorrect for an option the question does not have", () => {
			expect(verdict(single, answer(UNKNOWN))).toBe("incorrect");
		});
	});

	describe("select all that apply", () => {
		it("is correct only for exactly the correct set, in any order", () => {
			expect(verdict(multiple, answer(A, C))).toBe("correct");
			expect(verdict(multiple, answer(C, A))).toBe("correct");
		});

		it("is partly correct when some correct options are missing", () => {
			expect(verdict(multiple, answer(A))).toBe("partlyCorrect");
			expect(verdict(multiple, answer(C))).toBe("partlyCorrect");
		});

		it("is partly correct when a wrong option is chosen beside correct ones", () => {
			expect(verdict(multiple, answer(A, B))).toBe("partlyCorrect");
			expect(verdict(multiple, answer(A, B, C))).toBe("partlyCorrect");
		});

		it("is incorrect when no correct option is chosen", () => {
			expect(verdict(multiple, answer(B))).toBe("incorrect");
		});

		it("counts an option the question does not have as a wrong choice", () => {
			expect(verdict(multiple, answer(UNKNOWN))).toBe("incorrect");
			expect(verdict(multiple, answer(A, C, UNKNOWN))).toBe("partlyCorrect");
			expect(verdict(multiple, answer(A, UNKNOWN))).toBe("partlyCorrect");
		});

		it("is correct when the only correct option is chosen alone, and partly correct with a wrong one", () => {
			const oneCorrect: McqContent = { ...single, allowMultiple: true };
			expect(verdict(oneCorrect, answer(A))).toBe("correct");
			expect(verdict(oneCorrect, answer(A, B))).toBe("partlyCorrect");
			expect(verdict(oneCorrect, answer(B, C))).toBe("incorrect");
		});

		it("is correct when every option is correct and all are chosen", () => {
			const allCorrect: McqContent = {
				allowMultiple: true,
				options: multiple.options.map((option) => ({ ...option, correct: true })),
			};
			expect(verdict(allCorrect, answer(A, B, C))).toBe("correct");
			expect(verdict(allCorrect, answer(B))).toBe("partlyCorrect");
		});
	});

	describe("no answer", () => {
		it("is unanswered whatever the question", () => {
			expect(verdict(single, null)).toBe("unanswered");
			expect(verdict(multiple, null)).toBe("unanswered");
			expect(verdict(poll, null)).toBe("unanswered");
			expect(verdict({ ...poll, allowMultiple: true }, null)).toBe("unanswered");
		});
	});

	describe("a poll, which has no correct option", () => {
		it("is ungraded for any answer and shows no correct options", () => {
			expect(feedbackForMcq(poll, answer(A))).toEqual({ type: "io.github.m-messer.engageed.mcq", verdict: "ungraded", correctOptionIds: [] });
			expect(verdict({ ...poll, allowMultiple: true }, answer(A, B))).toBe("ungraded");
			expect(verdict(poll, answer(UNKNOWN))).toBe("ungraded");
		});
	});
});
