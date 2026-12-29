import { describe, expect, it } from "vitest";
import {
	createQuestionRequestSchema,
	MAX_QUESTIONS_PER_COLLECTION,
	feedbackVerdictSchema,
	QUESTION_EXPLANATION_MAX_LENGTH,
	questionExplanationSchema,
	questionEnvelopeSchema,
	questionListResponseSchema,
	questionResponseSchema,
	reorderQuestionsRequestSchema,
	updateQuestionRequestSchema,
} from "../../../src/questions/index.js";

const firstMessage = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
	result.error?.issues[0]?.message;

const ID = "6f1c8d3a-1b2c-4d5e-8f90-1234567890ab";
const OTHER = "0d4f6a2b-3c5d-4e6f-9a0b-1c2d3e4f5a6b";

const options = (count: number) =>
	Array.from({ length: count }, (_, index) => ({ text: `Option ${index + 1}`, correct: index === 0 }));

describe("createQuestionRequestSchema", () => {
	// Whether a type is installed is the plugin registry's to say (ADR-015),
	// so the request schema refuses only a missing or blank type.
	it("refuses a missing or blank type", () => {
		expect(firstMessage(createQuestionRequestSchema.safeParse({ prompt: "Q", content: {} }))).toBe("Unknown question type.");
		expect(firstMessage(createQuestionRequestSchema.safeParse({ type: "", prompt: "Q", content: {} }))).toBe("Unknown question type.");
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

describe("questionEnvelopeSchema", () => {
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
		type: "io.github.m-messer.engageed.mcq",
		content: { allowMultiple: false, options: [{ id: ID, text: "A", correct: true }, { id: OTHER, text: "B", correct: false }] },
	};

	it("says whether the question is on screen in a live session", () => {
		expect(questionEnvelopeSchema.parse({ ...stored, inUse: true }).inUse).toBe(true);
		expect(questionEnvelopeSchema.parse({ ...stored, inUse: false }).inUse).toBe(false);
	});

	it("refuses a stored question that does not say whether it is in use", () => {
		expect(questionEnvelopeSchema.safeParse(stored).success).toBe(false);
	});

	it("says when its content needs a newer plugin, and otherwise leaves the field out", () => {
		const question = { ...stored, inUse: false };

		expect(questionEnvelopeSchema.parse({ ...question, needsNewerPlugin: true }).needsNewerPlugin).toBe(true);
		expect(questionEnvelopeSchema.parse(question)).not.toHaveProperty("needsNewerPlugin");
		expect(questionEnvelopeSchema.safeParse({ ...question, needsNewerPlugin: false }).success).toBe(false);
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
		const body = { type: "io.github.m-messer.engageed.mcq", prompt: "Q", content: { options: options(2) } };
		expect(createQuestionRequestSchema.parse(body)).not.toHaveProperty("explanation");
		expect(createQuestionRequestSchema.parse({ ...body, explanation: "  " })).toMatchObject({ explanation: "" });
		expect(createQuestionRequestSchema.parse({ ...body, revealOnClose: true })).toMatchObject({ revealOnClose: true });
		expect(createQuestionRequestSchema.safeParse({ ...body, explanation: "x".repeat(2001) }).success).toBe(false);
		expect(createQuestionRequestSchema.safeParse({ ...body, revealOnClose: "yes" }).success).toBe(false);
	});
});

describe("feedbackVerdictSchema", () => {
	it("is the verdict every question type shares", () => {
		expect(feedbackVerdictSchema.options).toEqual(["correct", "partlyCorrect", "incorrect", "unanswered", "ungraded", "checking"]);
		expect(feedbackVerdictSchema.safeParse("wrong").success).toBe(false);
	});
});

/*
 * F14, slice retire-unions (M2): the question routes' bodies are envelopes
 * (ADR-015). Core owns the prompt, the explanation, reveal-on-close and the
 * stored fields; a type's content is its plugin's to parse, so these schemas
 * take and give a type no union lists, here one no plugin provides, with its
 * content as sent or as stored.
 */
describe("the question routes' bodies, for any type (M2)", () => {
	const TYPE = "org.example.hologram";
	const content = { frames: 3, axis: "z" };
	const stored = {
		id: ID,
		collectionId: OTHER,
		position: 0,
		prompt: "Which way does it face?",
		explanation: "",
		revealOnClose: false,
		hasResponses: false,
		inUse: false,
		createdAt: "2026-12-21T10:00:00.000Z",
		updatedAt: "2026-12-21T10:00:00.000Z",
		type: TYPE,
		content,
	};

	it.each([
		["createQuestionRequestSchema", createQuestionRequestSchema],
		["updateQuestionRequestSchema", updateQuestionRequestSchema],
	])("%s takes a question of any type and leaves its content to the plugin", (_name, schema) => {
		expect(schema.parse({ type: TYPE, prompt: "  Which way does it face? ", explanation: "North.", revealOnClose: true, content })).toEqual({
			type: TYPE,
			prompt: "Which way does it face?",
			explanation: "North.",
			revealOnClose: true,
			content,
		});
	});

	it.each([
		["createQuestionRequestSchema", createQuestionRequestSchema],
		["updateQuestionRequestSchema", updateQuestionRequestSchema],
	])("%s still checks what core owns of any type: the type's length and the prompt", (_name, schema) => {
		expect(firstMessage(schema.safeParse({ type: "x".repeat(121), prompt: "Q", content }))).toBe("Unknown question type.");
		expect(schema.safeParse({ type: TYPE, prompt: " ", content }).success).toBe(false);
		expect(schema.safeParse({ type: TYPE, prompt: "Q", explanation: "x".repeat(2001), content }).success).toBe(false);
	});

	it("gives a stored question of any type with its content as stored, alone and in a list", () => {
		expect(questionResponseSchema.parse({ question: stored })).toEqual({ question: stored });
		expect(questionListResponseSchema.parse({ questions: [stored] })).toEqual({ questions: [stored] });
	});

	it("still refuses a stored question that does not say whether it is in use, of any type", () => {
		const { inUse: _, ...withoutInUse } = stored;

		expect(questionResponseSchema.safeParse({ question: withoutInUse }).success).toBe(false);
		expect(questionListResponseSchema.safeParse({ questions: [withoutInUse] }).success).toBe(false);
	});
});
