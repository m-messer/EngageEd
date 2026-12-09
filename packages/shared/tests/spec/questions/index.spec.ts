import { describe, expect, it } from "vitest";
import {
	createQuestionRequestSchema,
	MAX_QUESTIONS_PER_COLLECTION,
	QUESTION_EXPLANATION_MAX_LENGTH,
	QUESTION_TYPES,
	questionExplanationSchema,
	questionSchema,
	reorderQuestionsRequestSchema,
} from "../../../src/questions/index.js";

const firstMessage = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
	result.error?.issues[0]?.message;

const ID = "6f1c8d3a-1b2c-4d5e-8f90-1234567890ab";
const OTHER = "0d4f6a2b-3c5d-4e6f-9a0b-1c2d3e4f5a6b";

const options = (count: number) =>
	Array.from({ length: count }, (_, index) => ({ text: `Option ${index + 1}`, correct: index === 0 }));

describe("createQuestionRequestSchema", () => {
	it("knows the mcq, maths expression and STACK types", () => {
		expect(QUESTION_TYPES).toEqual(["mcq", "mathsExpression", "stack"]);
	});

	it("refuses an unknown type", () => {
		const result = createQuestionRequestSchema.safeParse({ type: "essay", prompt: "Q", content: {} });
		expect(firstMessage(result)).toBe("Unknown question type.");
	});

	it("accepts 2 and 10 options and refuses 1 and 11", () => {
		for (const count of [2, 10]) {
			expect(createQuestionRequestSchema.safeParse({ type: "mcq", prompt: "Q", content: { options: options(count) } }).success).toBe(true);
		}
		expect(
			firstMessage(createQuestionRequestSchema.safeParse({ type: "mcq", prompt: "Q", content: { options: options(1) } })),
		).toBe("A multiple-choice question needs at least 2 options.");
		expect(
			firstMessage(createQuestionRequestSchema.safeParse({ type: "mcq", prompt: "Q", content: { options: options(11) } })),
		).toBe("A multiple-choice question can have at most 10 options.");
	});

	it("lower-cases option ids and treats two spellings of one id as a duplicate", () => {
		const ok = createQuestionRequestSchema.parse({
			type: "mcq",
			prompt: "Q",
			content: { options: [{ id: ID.toUpperCase(), text: "A", correct: true }, { text: "B", correct: false }] },
		});
		if (ok.type !== "mcq") {
			throw new Error("an mcq body parsed as another type");
		}
		expect(ok.content.options[0].id).toBe(ID);

		const duplicate = createQuestionRequestSchema.safeParse({
			type: "mcq",
			prompt: "Q",
			content: {
				options: [
					{ id: ID, text: "A", correct: true },
					{ id: ID.toUpperCase(), text: "B", correct: false },
				],
			},
		});
		expect(firstMessage(duplicate)).toBe("Each option can appear only once.");
	});
});

describe("reorderQuestionsRequestSchema", () => {
	it("lower-cases the ids", () => {
		expect(reorderQuestionsRequestSchema.parse({ questionIds: [ID.toUpperCase(), OTHER] })).toEqual({
			questionIds: [ID, OTHER],
		});
	});

	it("refuses an id given twice, in any letter case", () => {
		const result = reorderQuestionsRequestSchema.safeParse({ questionIds: [ID, ID.toUpperCase()] });
		expect(firstMessage(result)).toBe("Each question can appear only once.");
	});

	it("refuses more ids than a collection can hold, and non-UUIDs", () => {
		const tooMany = Array.from({ length: MAX_QUESTIONS_PER_COLLECTION + 1 }, () => crypto.randomUUID());
		expect(reorderQuestionsRequestSchema.safeParse({ questionIds: tooMany }).success).toBe(false);
		expect(reorderQuestionsRequestSchema.safeParse({ questionIds: ["order"] }).success).toBe(false);
		expect(firstMessage(reorderQuestionsRequestSchema.safeParse({}))).toBe("You must give the questions in their new order.");
	});

	it("says why in its own words for too many ids and for a non-UUID", () => {
		const tooMany = Array.from({ length: MAX_QUESTIONS_PER_COLLECTION + 1 }, () => crypto.randomUUID());
		expect(firstMessage(reorderQuestionsRequestSchema.safeParse({ questionIds: tooMany }))).toBe(
			`A collection can have at most ${MAX_QUESTIONS_PER_COLLECTION} questions.`,
		);
		expect(firstMessage(reorderQuestionsRequestSchema.safeParse({ questionIds: ["order"] }))).toBe("Each id must be a valid UUID.");
	});
});

describe("an option id", () => {
	it("is refused in its own words when it is not a UUID", () => {
		const result = createQuestionRequestSchema.safeParse({
			type: "mcq",
			prompt: "Q",
			content: { options: [{ id: "nope", text: "A", correct: true }, { text: "B", correct: false }] },
		});
		expect(firstMessage(result)).toBe("Each id must be a valid UUID.");
	});
});

describe("questionSchema", () => {
	const stored = {
		id: ID,
		collectionId: OTHER,
		position: 0,
		prompt: "Q",
		explanation: "",
		revealOnClose: false,
		hasResponses: true,
		createdAt: "2026-11-22T09:00:00.000Z",
		updatedAt: "2026-11-22T09:00:00.000Z",
		type: "mcq",
		content: { allowMultiple: false, options: [{ id: ID, text: "A", correct: true }, { id: OTHER, text: "B", correct: false }] },
	};

	it("says whether the question is on screen in a live session", () => {
		expect(questionSchema.parse({ ...stored, inUse: true }).inUse).toBe(true);
		expect(questionSchema.parse({ ...stored, inUse: false }).inUse).toBe(false);
	});

	it("refuses a stored question that does not say whether it is in use", () => {
		expect(questionSchema.safeParse(stored).success).toBe(false);
	});
});

describe("questionExplanationSchema", () => {
	it("allows at most 2000 characters", () => {
		expect(QUESTION_EXPLANATION_MAX_LENGTH).toBe(2000);
		const longest = "x".repeat(QUESTION_EXPLANATION_MAX_LENGTH);
		expect(questionExplanationSchema.parse(longest)).toBe(longest);
		expect(firstMessage(questionExplanationSchema.safeParse(`${longest}x`))).toBe(
			"The explanation must be at most 2000 characters long.",
		);
	});

	it("trims the ends, normalises line endings and keeps Markdown as written", () => {
		expect(questionExplanationSchema.parse("  Because $x^2$.\r\n\r\n**Yes**\r  ")).toBe("Because $x^2$.\n\n**Yes**");
	});

	it("turns empty and blank text into an empty explanation", () => {
		expect(questionExplanationSchema.parse("")).toBe("");
		expect(questionExplanationSchema.parse("   \n\t \n")).toBe("");
	});

	it("refuses control characters other than the line break, and text that is not a string", () => {
		expect(firstMessage(questionExplanationSchema.safeParse("Because\u0007"))).toBe("The text cannot contain control characters.");
		expect(firstMessage(questionExplanationSchema.safeParse("Because\u202e"))).toBe(
			"The text cannot contain text-direction control characters.",
		);
		expect(firstMessage(questionExplanationSchema.safeParse(42))).toBe("The explanation must be text.");
	});

	it("is optional in a question the instructor sends", () => {
		const body = { type: "mcq", prompt: "Q", content: { options: options(2) } };
		expect(createQuestionRequestSchema.parse(body)).not.toHaveProperty("explanation");
		expect(createQuestionRequestSchema.parse({ ...body, explanation: "  " })).toMatchObject({ explanation: "" });
		expect(createQuestionRequestSchema.parse({ ...body, revealOnClose: true })).toMatchObject({ revealOnClose: true });
		expect(createQuestionRequestSchema.safeParse({ ...body, explanation: "x".repeat(2001) }).success).toBe(false);
		expect(createQuestionRequestSchema.safeParse({ ...body, revealOnClose: "yes" }).success).toBe(false);
	});
});
