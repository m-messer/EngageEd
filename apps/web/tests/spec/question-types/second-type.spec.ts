import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h, type PropType } from "vue";
import { VTextField } from "vuetify/components";
import * as questionsApi from "../../../src/api/questions";
import { registerQuestionType } from "../../../src/question-types";
import { defineQuestionType, type InputParser } from "../../../src/question-types/types";
import { resetAuth, setUser } from "../../../src/stores/auth";
import {
	accessibleName,
	byId,
	click,
	mcqQuestion,
	type MockedAxios,
	mountRoute,
	settle,
	stubVisualViewport,
	type,
	uuid,
	week3,
} from "../../questions";
import { instructor } from "../../utils";

// Proves the question-type seam: a type the app has never seen, registered
// here and nowhere else, works in the question list and the editor shell
// without any change to their code. The shared contract does not know the
// type, so the API module is mocked instead of parsing real responses.

vi.mock("../../../src/api/questions", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/api/questions")>();
	return { ...actual, listQuestions: vi.fn(), getQuestion: vi.fn(), createQuestion: vi.fn(), updateQuestion: vi.fn() };
});

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;
const api = vi.mocked(questionsApi);

interface ShortQuestion {
	id: string
	collectionId: string
	type: "short"
	position: number
	prompt: string
	hasResponses: boolean
	inUse: boolean
	createdAt: string
	updatedAt: string
	content: { answer: string }
}

interface ShortDraft { answer: string }

const ShortSummary = defineComponent({
	props: { question: { type: Object as PropType<ShortQuestion>, required: true }, idPrefix: { type: String, required: true } },
	setup: (props) => () => h("p", { class: "short-summary" }, `Model answer: ${props.question.content.answer}`),
});

const ShortEditor = defineComponent({
	props: {
		modelValue: { type: Object as PropType<ShortDraft>, required: true },
		idPrefix: { type: String, required: true },
		readonly: Boolean,
	},
	setup: (props) => () => h(VTextField, {
		"id": `${props.idPrefix}-answer`,
		"label": "Model answer",
		"modelValue": props.modelValue.answer,
		"onUpdate:modelValue": (value: string) => {
			// eslint-disable-next-line vue/no-mutating-props
			props.modelValue.answer = value;
		},
		"rules": [(value: unknown) => (String(value ?? "").trim() ? true : "You must enter the model answer.")],
	}),
});

/** Stands in for the type's shared zod schema: trims, and refuses the answer "contradiction" as a whole-question issue. */
const shortInputSchema: InputParser = {
	safeParse(value: unknown) {
		const input = value as { type: string, prompt: string, content: { answer: string } };
		if (input.content.answer.trim() === "contradiction") {
			return { success: false, error: { issues: [{ message: "The answer contradicts the question.", path: ["content"] }] } };
		}
		return { success: true, data: { type: input.type, prompt: input.prompt.trim(), content: { answer: input.content.answer.trim() } } };
	},
};

const short = defineQuestionType<ShortQuestion, ShortDraft>({
	type: "short",
	label: "Short answer",
	noun: "short-answer question",
	summary: ShortSummary,
	editor: ShortEditor,
	emptyDraft: () => ({ answer: "" }),
	toDraft: (question) => ({ answer: question.content.answer }),
	toContent: (draft) => ({ answer: draft.answer }),
	inputSchema: shortInputSchema,
	// Students answering are not part of this seam test.
	answer: defineComponent({ setup: () => () => h("p", "Short answer") }),
	emptyAnswer: () => ({ type: "short", text: "" }),
	// Nor are its results: the session page's results shell has its own seam test.
	results: defineComponent({ setup: () => () => h("p", "Short answer results") }),
});

const shortQuestion: ShortQuestion = {
	id: uuid(5001),
	collectionId: week3.id,
	type: "short",
	position: 1,
	prompt: "What is six times seven?",
	hasResponses: false,
	inUse: false,
	createdAt: "2026-11-12T09:00:00.000Z",
	updatedAt: "2026-11-12T09:00:00.000Z",
	content: { answer: "42" },
};

let unregister: () => void;
let wrapper: VueWrapper | undefined;

beforeAll(() => {
	unregister = registerQuestionType(short);
});

afterAll(() => {
	unregister();
});

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === `/api/collections/${week3.id}`) {
			return { status: 200, data: { collection: week3 } };
		}
		throw new Error(`unexpected GET ${url}`);
	});
	api.listQuestions.mockResolvedValue([mcqQuestion(1), shortQuestion] as never);
	api.getQuestion.mockResolvedValue(shortQuestion as never);
	api.createQuestion.mockResolvedValue({ ...shortQuestion, position: 2 } as never);
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("a second question type, registered only in this test", () => {
	test("the list shows it with its own label and summary, beside a multiple-choice question", async () => {
		wrapper = await mountRoute(`/collections/${week3.id}`);

		const items = [...document.querySelectorAll("#questions-list > li")];
		expect(items).toHaveLength(2);
		expect(items[0].textContent).toContain("Multiple choice");
		expect(items[1].textContent).toContain("Short answer");
		expect(items[1].querySelector(".short-summary")?.textContent).toBe("Model answer: 42");
		expect(byId(`edit-question-${shortQuestion.id}`).getAttribute("href")).toBe(`/collections/${week3.id}/questions/${shortQuestion.id}`);
	});

	test("with two types, Add a question offers each of them", async () => {
		wrapper = await mountRoute(`/collections/${week3.id}`);

		await click("add-question-btn");
		const links = [...document.querySelectorAll<HTMLAnchorElement>("#add-question-menu a")];
		expect(links.map((a) => [a.textContent?.trim(), a.getAttribute("href")])).toEqual([
			["Multiple choice", `/collections/${week3.id}/questions/new?type=mcq`],
			["Short answer", `/collections/${week3.id}/questions/new?type=short`],
		]);
	});

	test("the editor shell renders its editor, validates its field and sends its input", async () => {
		wrapper = await mountRoute(`/collections/${week3.id}/questions/new?type=short`);

		expect(byId("question-editor-title").textContent).toContain("New short-answer question");
		expect(document.querySelector(".mcq-options")).toBeNull();

		await type("question-prompt", "What is six times seven?");
		await click("question-save");
		expect(api.createQuestion).not.toHaveBeenCalled();
		expect(document.activeElement?.id).toBe("question-answer");

		await type("question-answer", " 42 ");
		await click("question-save");
		expect(api.createQuestion).toHaveBeenCalledWith(week3.id, {
			type: "short",
			prompt: "What is six times seven?",
			content: { answer: "42" },
		});
	});

	test("the shell gives it the explanation field and the reveal-on-close checkbox too, as it owns them (ADR-011)", async () => {
		wrapper = await mountRoute(`/collections/${week3.id}/questions/new?type=short`);

		const fields = [...document.querySelectorAll<HTMLTextAreaElement>("textarea:not(.v-textarea__sizer)")];
		expect(fields.map(accessibleName)).toContain("Explanation (optional)");
		const boxes = [...document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
		expect(boxes.map(accessibleName)).toContain("Reveal the answer when this question closes");
	});

	test("an issue with the question as a whole, from the type's schema, is shown and nothing is sent", async () => {
		wrapper = await mountRoute(`/collections/${week3.id}/questions/new?type=short`);

		await type("question-prompt", "Q");
		await type("question-answer", "contradiction");
		await click("question-save");

		expect(api.createQuestion).not.toHaveBeenCalled();
		expect(byId("question-form-error").textContent).toContain("The answer contradicts the question.");
		expect(document.activeElement?.id).toBe("question-form-error");
	});

	test("editing pre-fills from the type's draft conversion", async () => {
		wrapper = await mountRoute(`/collections/${week3.id}/questions/${shortQuestion.id}`);
		await settle();

		expect(byId("question-editor-title").textContent).toContain("Edit question 2");
		expect(byId<HTMLInputElement>("question-answer").value).toBe("42");
	});

	test("a type nobody registered is refused by the editor", async () => {
		wrapper = await mountRoute(`/collections/${week3.id}/questions/new?type=essay`);

		expect(byId("question-editor-title").textContent).toContain("Unknown question type");
		expect(document.getElementById("question-editor-form")).toBeNull();
	});
});
