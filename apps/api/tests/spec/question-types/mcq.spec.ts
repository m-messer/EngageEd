import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { mcqContentSchema, QUESTION_TYPES, type Question } from "@engageed/shared";
import { questionTypes, toStoredContent } from "../../../src/question-types";
import { MCQ_UNKNOWN_OPTION, mcqQuestionType } from "../../../src/question-types/mcq";
import { QuestionContentError } from "../../../src/question-types/types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const stored = (ids: string[]) => ({
	allowMultiple: false,
	options: ids.map((id, index) => ({ id, text: `Stored ${index}`, correct: index === 0 })),
});

describe("the question-type registry", () => {
	it("has a module for every shared question type and nothing else", () => {
		expect(Object.keys(questionTypes).sort()).toEqual([...QUESTION_TYPES].sort());
	});

	it("refuses to replace content with another type's", () => {
		const previous = { type: "other" } as unknown as Question;
		expect(() => toStoredContent({ type: "mcq", prompt: "Q", content: { options: [] } }, previous)).toThrow(/cannot replace/);
	});
});

describe("mcqQuestionType.toStoredContent", () => {
	it("stores allowMultiple, single choice when it is left out", () => {
		const options = [{ text: "A", correct: true }, { text: "B", correct: false }];
		expect(mcqQuestionType.toStoredContent({ options, allowMultiple: true }, undefined).allowMultiple).toBe(true);
		expect(mcqQuestionType.toStoredContent({ options }, undefined).allowMultiple).toBe(false);
	});

	it("gives every option a fresh lower-case UUID on create, ignoring sent ids", () => {
		const sent = randomUUID();
		const content = mcqQuestionType.toStoredContent(
			{ options: [{ id: sent, text: "A", correct: true }, { text: "B", correct: false }] },
			undefined,
		);
		expect(mcqContentSchema.parse(content)).toEqual(content);
		const ids = content.options.map(({ id }) => id);
		expect(ids.every((id) => UUID.test(id))).toBe(true);
		expect(ids).not.toContain(sent);
		expect(new Set(ids).size).toBe(2);
		expect(content.options.map(({ text, correct }) => [text, correct])).toEqual([
			["A", true],
			["B", false],
		]);
	});

	it("keeps an id the question has, and gives new and repeated ones fresh ids", () => {
		const [keep, drop] = [randomUUID(), randomUUID()];
		const content = mcqQuestionType.toStoredContent(
			{
				options: [
					{ text: "New", correct: false },
					{ id: keep, text: "Kept", correct: true },
					// The input schema refuses a repeat; the module does not rely on that.
					{ id: keep, text: "Repeat", correct: false },
				],
			},
			stored([keep, drop]),
		);
		const [fresh, kept, repeat] = content.options;
		expect(kept).toEqual({ id: keep, text: "Kept", correct: true });
		for (const option of [fresh, repeat]) {
			expect([keep, drop]).not.toContain(option.id);
		}
		expect(new Set(content.options.map(({ id }) => id)).size).toBe(3);
	});

	it("refuses an id the question does not have when replacing", () => {
		const keep = randomUUID();
		const replace = () =>
			mcqQuestionType.toStoredContent(
				{
					options: [
						{ id: keep, text: "Kept", correct: true },
						{ id: randomUUID(), text: "Foreign", correct: false },
					],
				},
				stored([keep]),
			);
		expect(replace).toThrow(QuestionContentError);
		expect(replace).toThrow(MCQ_UNKNOWN_OPTION);
	});

	it("matches a stored upper-case id against the lower-cased input", () => {
		const id = randomUUID();
		const content = mcqQuestionType.toStoredContent({ options: [{ id, text: "A", correct: true }] }, stored([id.toUpperCase()]));
		expect(content.options[0].id).toBe(id);
	});
});
