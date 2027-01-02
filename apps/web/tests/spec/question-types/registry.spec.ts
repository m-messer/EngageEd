import { mcqAnswerSchema, mcqQuestionInputSchema } from "@engageed/plugin-mcq";
import { emptyMcqDraft, mcqContentFromDraft, mcqDraftFromQuestion, newMcqOption } from "@engageed/plugin-mcq/web";
import { mathsExpressionAnswerSchema, mathsExpressionQuestionInputSchema } from "@engageed/plugin-maths-expression";
import { stackAnswerSchema, stackQuestionInputSchema } from "@engageed/plugin-stack";
import { pluginManifestSchema } from "@engageed/plugin-sdk";
import { describe, expect, test } from "vitest";
import { isAudienceQuestionType, questionType, questionTypes, registerQuestionType } from "../../../src/question-types";
import { mathsExpressionQuestion, mcqQuestion, stackQuestion } from "../../questionFixtures";

// The web registry is built from the installed plugins' web entries
// (ADR-015): each is a `WebQuestionPlugin`, its manifest and shared part with
// a web part beside them, and every component of a type comes from one of
// its web part's two loaders: the student's or the instructor's.

/** The installed types, in the order instructors are offered them. */
const INSTALLED = ["io.github.m-messer.engageed.mcq", "io.github.m-messer.engageed.maths-expression", "io.github.m-messer.engageed.stack", "io.github.m-messer.engageed.short-answer", "io.github.m-messer.engageed.qa"] as const;

/** The component kinds every type's student loader gives. */
const STUDENT_KINDS = ["answer", "feedback"] as const;

/** The component kinds every type's instructor loader gives. */
const INSTRUCTOR_KINDS = ["summary", "editor", "results"] as const;

/** The answer a student starts from, with its type, as the student's page sends it. */
function startingAnswer(type: string) {
	return { ...questionType(type)?.web.emptyAnswer?.(), type };
}

describe("question-type registry", () => {
	test("has a web plugin for every installed type, in the configured order", () => {
		expect(questionTypes().map((plugin) => plugin.type)).toEqual([...INSTALLED]);
		for (const type of INSTALLED) {
			const plugin = questionType(type);
			expect(plugin, `no web plugin for "${type}"`).toBeDefined();
			expect(pluginManifestSchema.safeParse(plugin?.manifest).success, `the manifest of "${type}"`).toBe(true);
			expect(plugin?.shared.schemas.contentInput, `the shared part of "${type}"`).toBeTruthy();
			expect(plugin?.web.label).toBeTruthy();
			expect(plugin?.web.noun).toBeTruthy();
			expect(typeof plugin?.web.loadStudentComponents).toBe("function");
			expect(typeof plugin?.web.loadInstructorComponents).toBe("function");
		}
	});

	test("every component of a type comes from its web part's loaders, never from the entry itself", async () => {
		for (const type of INSTALLED) {
			const plugin = questionType(type)!;
			for (const kind of [...STUDENT_KINDS, ...INSTRUCTOR_KINDS]) {
				expect(kind in plugin, `"${type}" carries its ${kind} component outside its loaders`).toBe(false);
				expect(kind in plugin.web, `"${type}" carries its ${kind} component outside its loaders`).toBe(false);
			}
			const student = await plugin.web.loadStudentComponents();
			for (const kind of STUDENT_KINDS) {
				expect(student[kind], `no ${kind} component for "${type}"`).toBeTruthy();
			}
			const instructor = await plugin.web.loadInstructorComponents();
			for (const kind of INSTRUCTOR_KINDS) {
				expect(instructor[kind], `no ${kind} component for "${type}"`).toBeTruthy();
			}
		}
	});

	test("unknown types are undefined, and a registered type can be removed again", () => {
		expect(questionType("org.example.essay")).toBeUndefined();
		const mcq = questionType("io.github.m-messer.engageed.mcq")!;
		const fake = { ...mcq, type: "org.example.essay", web: { ...mcq.web, label: "Essay" } };
		const unregister = registerQuestionType(fake);
		expect(questionType("org.example.essay")).toBe(fake);
		expect(questionTypes().map((plugin) => plugin.type)).toEqual([...INSTALLED, "org.example.essay"]);
		unregister();
		expect(questionType("org.example.essay")).toBeUndefined();
		expect(questionTypes().map((plugin) => plugin.type)).toEqual([...INSTALLED]);
	});

	test("a type collects audience questions when its loaded plugin's shared part says so, whatever its type (F18)", () => {
		const mcq = questionType("io.github.m-messer.engageed.mcq")!;
		const discussion = { ...mcq, type: "org.example.discussion", shared: { ...mcq.shared, audienceQuestions: true as const } };
		expect(isAudienceQuestionType("org.example.discussion")).toBe(false);
		const unregister = registerQuestionType(discussion);
		try {
			expect(isAudienceQuestionType("org.example.discussion")).toBe(true);
			expect(isAudienceQuestionType("io.github.m-messer.engageed.mcq")).toBe(false);
		} finally {
			unregister();
		}
		expect(isAudienceQuestionType("org.example.discussion")).toBe(false);
	});
});

describe("multiple-choice answer", () => {
	test("starts with no option chosen, which its plugin's answer schema refuses with its own message", () => {
		const empty = startingAnswer("io.github.m-messer.engageed.mcq");

		expect(empty).toEqual({ type: "io.github.m-messer.engageed.mcq", optionIds: [] });
		const parsed = mcqAnswerSchema.safeParse(empty);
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
		const parsed = mcqQuestionInputSchema.safeParse({ type: "io.github.m-messer.engageed.mcq", prompt: "Poll?", content: mcqContentFromDraft(draft) });
		expect(parsed.success).toBe(true);
	});
});

describe("maths expression type (F12)", () => {
	const maths = () => questionType("io.github.m-messer.engageed.maths-expression")?.web;

	test("is offered as \"Maths expression\", a \"maths expression question\"", () => {
		expect(maths()?.label).toBe("Maths expression");
		expect(maths()?.noun).toBe("maths expression question");
	});

	test("a stored question's draft gives back its accepted answers and groups to show, in order", () => {
		const question = mathsExpressionQuestion(1, { content: { acceptedAnswers: ["2x+2", "2\\left(x+1\\right)", "x+x+2"], maxGroups: 4 } });
		const definition = maths()!;

		expect(definition.toContent(definition.toDraft(question.content))).toStrictEqual({ acceptedAnswers: ["2x+2", "2\\left(x+1\\right)", "x+x+2"], maxGroups: 4 });
	});

	test("a new draft has one empty accepted answer, which the shared contract refuses, and 10 groups to show", () => {
		const definition = maths()!;
		const content = definition.toContent(definition.emptyDraft()) as { acceptedAnswers?: unknown, maxGroups?: unknown };

		expect(content.acceptedAnswers).toEqual([""]);
		expect(content.maxGroups).toBe(10);
		const parsed = mathsExpressionQuestionInputSchema.safeParse({ type: "io.github.m-messer.engageed.maths-expression", prompt: "Simplify.", content });
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues[0]?.message).toBe("You must enter each accepted answer.");
	});

	test("starts a student's answer empty, which its plugin's answer schema refuses with its own message", () => {
		const empty = startingAnswer("io.github.m-messer.engageed.maths-expression");

		const parsed = mathsExpressionAnswerSchema.safeParse(empty);
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues[0]?.message).toBe("You must enter an answer.");
	});
});

describe("STACK type (F12)", () => {
	const stack = () => questionType("io.github.m-messer.engageed.stack")?.web;

	/** The STACK web part, failing the test by name when the registry has none. */
	function stackDefinition() {
		const definition = stack();
		expect(definition, "the web registry has a \"stack\" type").toBeDefined();
		return definition!;
	}

	test("is offered as \"STACK question\", a \"STACK question\"", () => {
		expect(stack()?.label).toBe("STACK question");
		expect(stack()?.noun).toBe("STACK question");
	});

	test.each(["AlgEquiv", "EqualComAss", "FacForm", "Expanded"] as const)(
		"a stored question's draft gives back its teacher answer, the answer test %s and its groups to show",
		(answerTest) => {
			const question = stackQuestion(1, { content: { teacherAnswer: "\\left(x+1\\right)^2", answerTest, maxGroups: 4 } });
			const definition = stackDefinition();

			expect(definition.toContent(definition.toDraft(question.content))).toStrictEqual({ teacherAnswer: "\\left(x+1\\right)^2", answerTest, maxGroups: 4 });
		},
	);

	test("a new draft has an empty teacher answer, which the shared contract refuses, algebraic equivalence and 10 groups to show", () => {
		const definition = stackDefinition();
		const content = definition.toContent(definition.emptyDraft()) as { teacherAnswer?: unknown, answerTest?: unknown, maxGroups?: unknown };

		expect(content).toStrictEqual({ teacherAnswer: "", answerTest: "AlgEquiv", maxGroups: 10 });
		const parsed = stackQuestionInputSchema.safeParse({ type: "io.github.m-messer.engageed.stack", prompt: "Expand.", content });
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues[0]?.message).toBe("You must enter the teacher answer.");
	});

	test("a 503 on save says the checker is unavailable and to try again", () => {
		const message = stack()?.unavailableMessage ?? "";

		expect(message).toMatch(/checker/i);
		expect(message).toMatch(/try again/i);
	});

	test("starts a student's answer empty, which its plugin's answer schema refuses with its own message", () => {
		const empty = startingAnswer("io.github.m-messer.engageed.stack");

		expect(empty).toEqual({ type: "io.github.m-messer.engageed.stack", latex: "" });
		const parsed = stackAnswerSchema.safeParse(empty);
		expect(parsed.success).toBe(false);
		expect(parsed.error?.issues[0]?.message).toBe("You must enter an answer.");
	});
});
