import { answerSchema, mathsExpressionQuestionInputSchema, mcqQuestionInputSchema, QUESTION_TYPES, stackQuestionInputSchema, studentQuestionSchema } from "@engageed/shared";
import { describe, expect, test } from "vitest";
import { questionType, questionTypes, registerQuestionType } from "../../../src/question-types";
import { emptyMcqDraft, mcqContentFromDraft, mcqDraftFromQuestion, newMcqOption } from "../../../src/question-types/mcq/draft";
import { mathsExpressionQuestion, mcqQuestion, stackQuestion } from "../../questionFixtures";

describe("question-type registry", () => {
	test("has an entry for every type in the shared contract", () => {
		for (const type of QUESTION_TYPES) {
			const entry = questionType(type);
			expect(entry, `no web entry for "${type}"`).toBeDefined();
			expect(entry?.label).toBeTruthy();
			expect(entry?.summary).toBeTruthy();
			expect(entry?.editor).toBeTruthy();
			expect(entry?.answer).toBeTruthy();
			expect(entry?.results).toBeTruthy();
		}
		expect(questionTypes().map((t) => t.type)).toEqual([...QUESTION_TYPES]);
	});

	test("every type has a student feedback component, imported eagerly so it shows the moment an answer is revealed (ADR-011)", () => {
		for (const type of QUESTION_TYPES) {
			const feedback = (questionType(type) as { feedback?: object } | undefined)?.feedback;
			expect(feedback, `no feedback component for "${type}"`).toBeTruthy();
			expect(feedback && "__asyncLoader" in feedback, `the feedback component of "${type}" is not lazy`).toBe(false);
		}
	});

	test("unknown types are undefined, and a registered type can be removed again", () => {
		expect(questionType("essay")).toBeUndefined();
		const fake = { ...questionType("mcq")!, type: "essay", label: "Essay" };
		const unregister = registerQuestionType(fake);
		expect(questionType("essay")).toBe(fake);
		expect(questionTypes().map((t) => t.type)).toContain("essay");
		unregister();
		expect(questionType("essay")).toBeUndefined();
	});
});

describe("multiple-choice answer", () => {
	test("starts with no option chosen, which the shared contract refuses with its own message", () => {
		const question = studentQuestionSchema.parse(mcqQuestion(1));
		const empty = questionType("mcq")!.emptyAnswer(question);

		expect(empty).toEqual({ type: "mcq", optionIds: [] });
		const parsed = answerSchema.safeParse(empty);
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues[0]?.message).toBe("You must choose an option.");
	});
});

describe("multiple-choice draft", () => {
	test("a new draft has two empty options, none correct, with distinct keys and no ids", () => {
		const draft = emptyMcqDraft();
		expect(draft.options).toHaveLength(2);
		expect(draft.options.map((o) => [o.text, o.correct, o.id])).toEqual([["", false, undefined], ["", false, undefined]]);
		expect(draft.allowMultiple).toBe(false);
		expect(new Set(draft.options.map((o) => o.key)).size).toBe(2);
	});

	test("a stored question's draft keeps option ids, and its content sends them back", () => {
		const question = mcqQuestion(1);
		const draft = mcqDraftFromQuestion(question);
		draft.options.push({ ...newMcqOption(), text: "Added" });

		expect(mcqContentFromDraft(draft)).toEqual({
			allowMultiple: false,
			options: [
				{ id: question.content.options[0].id, text: "Right 1", correct: true },
				{ id: question.content.options[1].id, text: "Wrong 1", correct: false },
				{ text: "Added", correct: false },
			],
		});
		expect(mcqContentFromDraft(draft).options[2]).not.toHaveProperty("id");
	});

	test("a select-all-that-apply question's draft keeps allowMultiple, and its content sends it", () => {
		const question = mcqQuestion(1, { content: { allowMultiple: true, options: mcqQuestion(1).content.options } });
		const draft = mcqDraftFromQuestion(question);
		expect(draft.allowMultiple).toBe(true);
		expect(mcqContentFromDraft(draft).allowMultiple).toBe(true);
	});

	test("the content passes the shared input schema, including with no correct option", () => {
		const draft = emptyMcqDraft();
		draft.options[0].text = "Yes";
		draft.options[1].text = "No";
		const parsed = mcqQuestionInputSchema.safeParse({ type: "mcq", prompt: "Poll?", content: mcqContentFromDraft(draft) });
		expect(parsed.success).toBe(true);
	});
});

describe("maths expression type (F12)", () => {
	const maths = () => questionType("mathsExpression");

	test("is offered as \"Maths expression\", a \"maths expression question\"", () => {
		expect(maths()?.label).toBe("Maths expression");
		expect(maths()?.noun).toBe("maths expression question");
	});

	test("its editor is loaded only when an editor opens", () => {
		const editor = maths()?.editor as object | undefined;
		expect(editor && "__asyncLoader" in editor, "the maths expression editor is lazy").toBe(true);
	});

	test("a stored question's draft gives back its accepted answers and groups to show, in order", () => {
		const question = mathsExpressionQuestion(1, { content: { acceptedAnswers: ["2x+2", "2\\left(x+1\\right)", "x+x+2"], maxGroups: 4 } });
		const definition = maths()!;

		expect(definition.toContent(definition.toDraft(question))).toStrictEqual({ acceptedAnswers: ["2x+2", "2\\left(x+1\\right)", "x+x+2"], maxGroups: 4 });
	});

	test("a new draft has one empty accepted answer, which the shared contract refuses, and 10 groups to show", () => {
		const definition = maths()!;
		const content = definition.toContent(definition.emptyDraft()) as { acceptedAnswers?: unknown, maxGroups?: unknown };

		expect(content.acceptedAnswers).toEqual([""]);
		expect(content.maxGroups).toBe(10);
		const parsed = mathsExpressionQuestionInputSchema.safeParse({ type: "mathsExpression", prompt: "Simplify.", content });
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues[0]?.message).toBe("You must enter each accepted answer.");
	});

	test("starts a student's answer empty, which the shared contract refuses with its own message", () => {
		const question = studentQuestionSchema.parse({ id: mcqQuestion(1).id, type: "mathsExpression", prompt: "Simplify.", content: {} });
		const empty = maths()?.emptyAnswer(question);

		const parsed = answerSchema.safeParse(empty);
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues[0]?.message).toBe("You must enter an answer.");
	});
});

describe("STACK type (F12)", () => {
	const stack = () => questionType("stack");

	/** The STACK definition, failing the test by name when the registry has none. */
	function stackDefinition() {
		const definition = stack();
		expect(definition, "the web registry has a \"stack\" type").toBeDefined();
		return definition!;
	}

	test("is offered as \"STACK question\", a \"STACK question\"", () => {
		expect(stack()?.label).toBe("STACK question");
		expect(stack()?.noun).toBe("STACK question");
	});

	test("its editor is loaded only when an editor opens", () => {
		const editor = stack()?.editor as object | undefined;
		expect(editor && "__asyncLoader" in editor, "the STACK editor is lazy").toBe(true);
	});

	test.each(["AlgEquiv", "EqualComAss", "FacForm", "Expanded"] as const)(
		"a stored question's draft gives back its teacher answer, the answer test %s and its groups to show",
		(answerTest) => {
			const question = stackQuestion(1, { content: { teacherAnswer: "\\left(x+1\\right)^2", answerTest, maxGroups: 4 } });
			const definition = stackDefinition();

			expect(definition.toContent(definition.toDraft(question))).toStrictEqual({ teacherAnswer: "\\left(x+1\\right)^2", answerTest, maxGroups: 4 });
		},
	);

	test("a new draft has an empty teacher answer, which the shared contract refuses, algebraic equivalence and 10 groups to show", () => {
		const definition = stackDefinition();
		const content = definition.toContent(definition.emptyDraft()) as { teacherAnswer?: unknown, answerTest?: unknown, maxGroups?: unknown };

		expect(content).toStrictEqual({ teacherAnswer: "", answerTest: "AlgEquiv", maxGroups: 10 });
		const parsed = stackQuestionInputSchema.safeParse({ type: "stack", prompt: "Expand.", content });
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues[0]?.message).toBe("You must enter the teacher answer.");
	});

	test("a 503 on save says the checker is unavailable and to try again", () => {
		const message = stack()?.unavailableMessage ?? "";

		expect(message).toMatch(/checker/i);
		expect(message).toMatch(/try again/i);
	});

	test("starts a student's answer empty, which the shared contract refuses with its own message", () => {
		const question = studentQuestionSchema.parse({ id: mcqQuestion(1).id, type: "stack", prompt: "Expand.", content: {} });
		const empty = stack()?.emptyAnswer(question);

		expect(empty).toEqual({ type: "stack", latex: "" });
		const parsed = answerSchema.safeParse(empty);
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues[0]?.message).toBe("You must enter an answer.");
	});
});
