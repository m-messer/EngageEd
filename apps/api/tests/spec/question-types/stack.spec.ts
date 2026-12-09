import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Answer, Question, QuestionInput } from "@engageed/shared";
import {
	questionTypes,
	referencesToCheck,
	toStoredContent,
	toStudentQuestion,
	validateAnswer,
} from "../../../src/question-types";
import { ANSWER_WRONG_TYPE, AnswerError } from "../../../src/question-types/types";

// F12 "maths input", slice 10 (stack-api): the API's module for the STACK
// type, reached through the registry (apps/api/src/question-types/index.ts),
// so the test does not name the module's own export. Its answers are checked
// by the STACK checker (ADR-012), so it is `checked`, and it has the checker
// read the teacher answer on save (ADR-013, "Authoring"); what it stores and
// what a student sees come from the shared contract. Values are cast past
// the shared unions while they lack the type.

type LooseModule = {
	checked?: unknown;
	toStoredContent(input: unknown, previous: unknown): unknown;
	toStudentContent(content: unknown): unknown;
	validateAnswer(content: unknown, answer: unknown): void;
};

/** The registry's STACK module, or a failure that says it is missing. */
function stackModule(): LooseModule {
	const module = (questionTypes as unknown as Record<string, LooseModule | undefined>).stack;
	if (module === undefined) {
		throw new Error("the API's question-type registry has no stack module yet");
	}
	return module;
}

const input = (content: object) => ({ type: "stack", prompt: "Factorise", content }) as unknown as QuestionInput;

const stored = { teacherAnswer: "(x-1)(x+1)", answerTest: "FacForm", maxGroups: 7 };

const question = {
	id: randomUUID(),
	type: "stack",
	prompt: "Factorise $x^2-1$.",
	content: stored,
} as unknown as Pick<Question, "id" | "type" | "prompt" | "content">;

const answer = (latex: string) => ({ type: "stack", latex }) as unknown as Answer;

describe("the STACK question type on the API", () => {
	it("is in the registry and is checked, so each stored answer queues an evaluate job (ADR-013)", () => {
		expect(stackModule().checked).toBe(true);
	});

	it("stores the teacher answer and the answer test as sent, and 10 answer groups when maxGroups is left out", () => {
		stackModule();
		expect(toStoredContent(input({ teacherAnswer: "(x-1)(x+1)", answerTest: "FacForm" }), undefined)).toEqual({
			teacherAnswer: "(x-1)(x+1)",
			answerTest: "FacForm",
			maxGroups: 10,
		});
	});

	it("stores each of the four answer tests and the maxGroups the instructor sent", () => {
		stackModule();
		for (const answerTest of ["AlgEquiv", "EqualComAss", "FacForm", "Expanded"]) {
			expect(toStoredContent(input({ teacherAnswer: "x", answerTest, maxGroups: 50 }), undefined)).toEqual({
				teacherAnswer: "x",
				answerTest,
				maxGroups: 50,
			});
		}
	});

	it("stores nothing beyond the contract's content", () => {
		stackModule();
		const extra = input({ teacherAnswer: "x", answerTest: "AlgEquiv", maxGroups: 3, acceptedAnswers: ["y"] });
		expect(toStoredContent(extra, undefined)).toEqual({ teacherAnswer: "x", answerTest: "AlgEquiv", maxGroups: 3 });
	});

	it("replaces the whole content, so a replace that leaves maxGroups out goes back to 10", () => {
		stackModule();
		const previous = { ...question, content: stored } as unknown as Question;
		expect(toStoredContent(input({ teacherAnswer: "x^2+2x+1", answerTest: "Expanded" }), previous)).toEqual({
			teacherAnswer: "x^2+2x+1",
			answerTest: "Expanded",
			maxGroups: 10,
		});
	});

	it("shows a student the prompt and empty content, never the teacher answer, the answer test or maxGroups", () => {
		stackModule();
		const shown = toStudentQuestion(question);
		expect(shown).toEqual({ id: question.id, type: "stack", prompt: question.prompt, content: {} });
		const text = JSON.stringify(shown);
		expect(text).not.toContain("(x-1)(x+1)");
		expect(text).not.toContain("FacForm");
		expect(text).not.toContain("maxGroups");
	});

	it("takes any answer the shared schema took: whether it is right is the checker's business, later", () => {
		stackModule();
		expect(() => validateAnswer(question, answer("x^2-1"))).not.toThrow();
		expect(() => validateAnswer(question, answer("(x-1)(x+1)"))).not.toThrow();
	});

	it("refuses a maths expression or multiple-choice answer to a STACK question, and a STACK answer to either", () => {
		stackModule();
		const mathsAnswer = { type: "mathsExpression", latex: "(x-1)(x+1)" } as unknown as Answer;
		const mcqAnswer = { type: "mcq", optionIds: [randomUUID()] } as Answer;
		const maths = { type: "mathsExpression", content: { acceptedAnswers: ["x"], maxGroups: 10 } } as unknown as Pick<
			Question,
			"type" | "content"
		>;
		const mcq = {
			type: "mcq",
			content: { allowMultiple: false, options: [{ id: randomUUID(), text: "A", correct: true }] },
		} as Pick<Question, "type" | "content">;
		expect(() => validateAnswer(question, mathsAnswer)).toThrow(AnswerError);
		expect(() => validateAnswer(question, mathsAnswer)).toThrow(ANSWER_WRONG_TYPE);
		expect(() => validateAnswer(question, mcqAnswer)).toThrow(ANSWER_WRONG_TYPE);
		expect(() => validateAnswer(maths, answer("x"))).toThrow(ANSWER_WRONG_TYPE);
		expect(() => validateAnswer(mcq, answer("x"))).toThrow(ANSWER_WRONG_TYPE);
	});

	it("has the checker read the teacher answer on save, named as the teacher answer (ADR-013, \"Authoring\")", () => {
		stackModule();
		const toCheck = referencesToCheck(input({ teacherAnswer: "(x-1)(x+1)", answerTest: "FacForm" }));
		expect(toCheck).toBeDefined();
		expect(toCheck?.type).toBe("stack");
		expect(toCheck?.references).toHaveLength(1);
		expect(toCheck?.references[0]?.latex).toBe("(x-1)(x+1)");
		expect(toCheck?.references[0]?.name).toMatch(/teacher answer/i);
	});
});
