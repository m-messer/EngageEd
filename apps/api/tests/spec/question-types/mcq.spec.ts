import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type Answer, mcqContentSchema, QUESTION_TYPES, type Question } from "@engageed/shared";
import { questionTypes, toStoredContent, toStudentQuestion, validateAnswer } from "../../../src/question-types";
import {
	MCQ_ANSWER_ONE_OPTION,
	MCQ_ANSWER_UNKNOWN_OPTION,
	MCQ_UNKNOWN_OPTION,
	mcqQuestionType,
} from "../../../src/question-types/mcq";
import { ANSWER_WRONG_TYPE, AnswerError, QuestionContentError } from "../../../src/question-types/types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const stored = (ids: string[]) => ({
	allowMultiple: false,
	options: ids.map((id, index) => ({ id, text: `Stored ${index}`, correct: index === 0 })),
});

describe("the question-type registry", () => {
	it("has a module for every shared question type and nothing else", () => {
		expect(Object.keys(questionTypes).sort()).toEqual([...QUESTION_TYPES].sort());
	});

	it("says of every type whether it has a checker (ADR-013), as a boolean", () => {
		for (const [type, module] of Object.entries(questionTypes)) {
			expect(typeof (module as { checked?: unknown }).checked, `${type}.checked`).toBe("boolean");
		}
	});

	it("refuses to replace content with another type's", () => {
		const previous = { type: "other" } as unknown as Question;
		expect(() => toStoredContent({ type: "mcq", prompt: "Q", content: { options: [] } }, previous)).toThrow(/cannot replace/);
	});
});

describe("mcqQuestionType.checked", () => {
	it("is false: multiple choice is judged without a checker, so its answers are never queued for checking", () => {
		expect((mcqQuestionType as { checked?: unknown }).checked).toBe(false);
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

describe("mcqQuestionType.toStudentContent", () => {
	it("keeps allowMultiple and each option's id and text, in order, and never says which is correct", () => {
		const [a, b] = [randomUUID(), randomUUID()];
		const content = { allowMultiple: true, options: [{ id: a, text: "A", correct: true }, { id: b, text: "B", correct: false }] };

		const student = mcqQuestionType.toStudentContent(content);

		expect(student).toEqual({ allowMultiple: true, options: [{ id: a, text: "A" }, { id: b, text: "B" }] });
		expect(JSON.stringify(student)).not.toMatch(/correct/);
	});
});

describe("mcqQuestionType.validateAnswer", () => {
	const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
	const single = { allowMultiple: false, options: [a, b, c].map((id) => ({ id, text: id, correct: false })) };
	const multiple = { ...single, allowMultiple: true };

	it("accepts one of the question's options, and several when allowMultiple is set", () => {
		expect(() => mcqQuestionType.validateAnswer(single, { type: "mcq", optionIds: [b] })).not.toThrow();
		expect(() => mcqQuestionType.validateAnswer(multiple, { type: "mcq", optionIds: [a, c] })).not.toThrow();
	});

	it("refuses an option the question does not have, with AnswerError", () => {
		expect(() => mcqQuestionType.validateAnswer(multiple, { type: "mcq", optionIds: [a, randomUUID()] })).toThrow(
			new AnswerError(MCQ_ANSWER_UNKNOWN_OPTION),
		);
	});

	it("refuses more than one option when allowMultiple is not set, with AnswerError", () => {
		expect(() => mcqQuestionType.validateAnswer(single, { type: "mcq", optionIds: [a, b] })).toThrow(
			new AnswerError(MCQ_ANSWER_ONE_OPTION),
		);
	});

	it("refuses an empty selection, whatever the shared schema already checked", () => {
		expect(() => mcqQuestionType.validateAnswer(multiple, { type: "mcq", optionIds: [] })).toThrow(AnswerError);
	});
});

describe("the student view and answer dispatchers", () => {
	const [a, b] = [randomUUID(), randomUUID()];
	const question = {
		id: randomUUID(),
		type: "mcq" as const,
		prompt: "Which?",
		content: { allowMultiple: false, options: [{ id: a, text: "A", correct: true }, { id: b, text: "B", correct: false }] },
	};

	it("toStudentQuestion gives the id, type, prompt and the type's student content", () => {
		expect(toStudentQuestion(question)).toEqual({
			id: question.id,
			type: "mcq",
			prompt: "Which?",
			content: { allowMultiple: false, options: [{ id: a, text: "A" }, { id: b, text: "B" }] },
		});
	});

	it("validateAnswer goes to the question's type, and refuses an answer of another type with AnswerError", () => {
		expect(() => validateAnswer(question, { type: "mcq", optionIds: [a] })).not.toThrow();
		expect(() => validateAnswer(question, { type: "mcq", optionIds: [a, b] })).toThrow(AnswerError);
		const other = { type: "text", text: "A" } as unknown as Answer;
		expect(() => validateAnswer(question, other)).toThrow(new AnswerError(ANSWER_WRONG_TYPE));
	});
});
