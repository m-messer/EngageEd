import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Answer, Question, QuestionInput } from "@engageed/shared";
import { questionTypes, toStoredContent, toStudentQuestion, validateAnswer } from "../../../src/question-types";
import { ANSWER_WRONG_TYPE, AnswerError } from "../../../src/question-types/types";

// F12 "maths input", slice 6 (maths-expression-api): the API's module for the
// maths expression type, reached through the registry
// (apps/api/src/question-types/index.ts), so the test does not name the
// module's own export. Its answers are checked by a checker (ADR-012), so it
// is `checked`; what it stores and what a student sees come from the shared
// contract. Values are cast past the shared unions while they lack the type.

type LooseModule = {
	checked?: unknown;
	toStoredContent(input: unknown, previous: unknown): unknown;
	toStudentContent(content: unknown): unknown;
	validateAnswer(content: unknown, answer: unknown): void;
};

/** The registry's maths expression module, or a failure that says it is missing. */
function mathsModule(): LooseModule {
	const module = (questionTypes as unknown as Record<string, LooseModule | undefined>).mathsExpression;
	if (module === undefined) {
		throw new Error("the API's question-type registry has no mathsExpression module yet");
	}
	return module;
}

const input = (content: object) => ({ type: "mathsExpression", prompt: "Simplify", content }) as unknown as QuestionInput;

const stored = { acceptedAnswers: ["2x+2", "2(x+1)"], maxGroups: 7 };

const question = {
	id: randomUUID(),
	type: "mathsExpression",
	prompt: "Simplify $2(x+1)$.",
	content: stored,
} as unknown as Pick<Question, "id" | "type" | "prompt" | "content">;

const answer = (latex: string) => ({ type: "mathsExpression", latex }) as unknown as Answer;

describe("the maths expression question type on the API", () => {
	it("is in the registry and is checked, so each stored answer queues an evaluate job (ADR-013)", () => {
		expect(mathsModule().checked).toBe(true);
	});

	it("stores the accepted answers as sent and 10 answer groups when maxGroups is left out", () => {
		mathsModule();
		expect(toStoredContent(input({ acceptedAnswers: ["2x+2", "2(x+1)"] }), undefined)).toEqual({
			acceptedAnswers: ["2x+2", "2(x+1)"],
			maxGroups: 10,
		});
	});

	it("stores the maxGroups the instructor sent", () => {
		mathsModule();
		expect(toStoredContent(input({ acceptedAnswers: ["x"], maxGroups: 50 }), undefined)).toEqual({
			acceptedAnswers: ["x"],
			maxGroups: 50,
		});
	});

	it("replaces the whole content, so a replace that leaves maxGroups out goes back to 10", () => {
		mathsModule();
		const previous = { ...question, content: stored } as unknown as Question;
		expect(toStoredContent(input({ acceptedAnswers: ["x+1"] }), previous)).toEqual({ acceptedAnswers: ["x+1"], maxGroups: 10 });
	});

	it("shows a student the prompt and empty content, never an accepted answer or maxGroups", () => {
		mathsModule();
		const shown = toStudentQuestion(question);
		expect(shown).toEqual({ id: question.id, type: "mathsExpression", prompt: question.prompt, content: {} });
		expect(JSON.stringify(shown)).not.toContain("2x+2");
	});

	it("takes any answer the shared schema took: whether it is right is the checker's business, later", () => {
		mathsModule();
		expect(() => validateAnswer(question, answer("x^2+1"))).not.toThrow();
		expect(() => validateAnswer(question, answer("2x+2"))).not.toThrow();
	});

	it("refuses a multiple-choice answer to a maths expression question, and a maths answer to an MCQ", () => {
		mathsModule();
		const mcqAnswer = { type: "mcq", optionIds: [randomUUID()] } as Answer;
		const mcq = {
			type: "mcq",
			content: { allowMultiple: false, options: [{ id: randomUUID(), text: "A", correct: true }] },
		} as Pick<Question, "type" | "content">;
		expect(() => validateAnswer(question, mcqAnswer)).toThrow(AnswerError);
		expect(() => validateAnswer(question, mcqAnswer)).toThrow(ANSWER_WRONG_TYPE);
		expect(() => validateAnswer(mcq, answer("x"))).toThrow(ANSWER_WRONG_TYPE);
	});
});
