import { QUESTION_NEEDS_NEWER_PLUGIN } from "@engageed/shared";
import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h, type PropType } from "vue";
import * as questionsApi from "../../../../src/api/questions";
import { registerQuestionType } from "../../../../src/question-types";
import { resetAuth, setUser } from "../../../../src/stores/auth";
import { fakeWebPlugin, instructorComponents } from "../../../fakePlugins";
import { accessibleName, description, type MockedAxios, mountRoute, settle, stubVisualViewport, uuid, week3 } from "../../../questions";
import { httpError, instructor } from "../../../utils";

// F15 (ADR-016): content stored by a newer version of a type's plugin than
// the one this server runs comes to the instructor as stored, with
// `needsNewerPlugin: true`; the API answers 409 to replacing, opening or
// answering it. The plugin cannot read that content, so the page never hands
// it to the type: the list shows the question read-only, with the contract's
// sentence in place of its summary, and Edit disabled but Move and Delete
// still there; the editor shows it read-only without the type's editor and
// without turning the content into a draft. The type here is registered by
// the spec; the API module is mocked, as the contract does not know it.

vi.mock("../../../../src/api/questions", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../../src/api/questions")>();
	return { ...actual, listQuestions: vi.fn(), getQuestion: vi.fn() };
});

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;
const questions = vi.mocked(questionsApi);

const NEWER_TYPE = "org.example.newer";

const NewerSummary = defineComponent({
	props: { question: { type: Object as PropType<{ id: string }>, required: true }, idPrefix: { type: String, required: true } },
	setup: (props) => () => h("p", { class: "newer-summary" }, `Summary of ${props.question.id}`),
});

const NewerEditor = defineComponent({
	props: { modelValue: { type: Object, required: true }, idPrefix: { type: String, required: true }, readonly: Boolean },
	setup: (props) => () => h("input", { "id": `${props.idPrefix}-newer`, "aria-label": "Newer field" }),
});

function storedQuestion(n: number, overrides: Record<string, unknown> = {}) {
	return {
		id: uuid(7500 + n),
		collectionId: week3.id,
		type: NEWER_TYPE,
		position: n - 1,
		prompt: `Prompt ${n}`,
		explanation: "",
		revealOnClose: false,
		hasResponses: false,
		inUse: false,
		createdAt: "2026-12-27T09:00:00.000Z",
		updatedAt: "2026-12-27T09:00:00.000Z",
		content: { answers: ["42"] },
		...overrides,
	};
}

/** Stored by a later version of the type's plugin: a shape the one installed cannot read. */
const newer = storedQuestion(2, { content: { acceptedAnswers: [{ text: "42", weight: 1 }] }, needsNewerPlugin: true });

let toDraft: ReturnType<typeof vi.fn<(content: unknown) => unknown>>;
let unregister: (() => void) | undefined;
let wrapper: VueWrapper | undefined;

/** A button or link of the page by its accessible name. */
function control(name: string): HTMLElement | undefined {
	return [...document.querySelectorAll<HTMLElement>("button, a")].find((candidate) => accessibleName(candidate) === name);
}

const items = () => [...document.querySelectorAll("#questions-list > li")];

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === `/api/collections/${week3.id}`) {
			return { status: 200, data: { collection: week3 } };
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	const plugin = fakeWebPlugin(NEWER_TYPE, { loadInstructorComponents: async () => instructorComponents({ summary: NewerSummary, editor: NewerEditor }) }, "Newer");
	toDraft = vi.fn((content: unknown) => plugin.web.toDraft(content));
	unregister = registerQuestionType({ ...plugin, web: { ...plugin.web, toDraft } });
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	unregister?.();
	unregister = undefined;
});

describe("a question whose content needs a newer plugin, in the question list", () => {
	test("is listed read-only with the contract's sentence instead of its summary, and can be moved and deleted but not edited", async () => {
		questions.listQuestions.mockResolvedValue([storedQuestion(1), newer] as never);

		wrapper = await mountRoute(`/collections/${week3.id}`);
		await settle();

		expect(items()).toHaveLength(2);
		expect(items()[0].querySelector(".newer-summary")?.textContent, "a question of the type the plugin reads shows its summary").toBe(`Summary of ${uuid(7501)}`);
		expect(items()[1].querySelector(".newer-summary"), "its content never reaches the type").toBeNull();
		expect(items()[1].textContent).toContain(QUESTION_NEEDS_NEWER_PLUGIN);
		expect(items()[1].textContent).not.toMatch(/isn[’']t installed/);

		const edit = control("Edit question 2");
		expect(edit, "an Edit control for question 2").toBeDefined();
		expect(edit?.hasAttribute("disabled") || edit?.getAttribute("aria-disabled") === "true", "Edit is disabled").toBe(true);
		expect(edit?.getAttribute("href")).toBeNull();
		expect(description(edit!)).toContain(QUESTION_NEEDS_NEWER_PLUGIN);
		expect(control("Delete question 2")?.hasAttribute("disabled")).toBe(false);
		expect(control("Move question 2 up")?.hasAttribute("disabled")).toBe(false);
	});
});

describe("a question whose content needs a newer plugin, in the editor", () => {
	test("shows it read-only with the contract's sentence, without the type's editor, a draft of its content or a way to save", async () => {
		questions.getQuestion.mockResolvedValue(newer as never);

		wrapper = await mountRoute(`/collections/${week3.id}/questions/${newer.id}`);
		await settle();

		expect(document.body.textContent).toContain(QUESTION_NEEDS_NEWER_PLUGIN);
		expect(document.querySelector("h1")?.textContent?.trim()).not.toBe("Unknown question type");
		expect([...document.querySelectorAll("input")].some((input) => input.getAttribute("aria-label") === "Newer field"), "the type's editor").toBe(false);
		expect(toDraft, "its content is never made a draft").not.toHaveBeenCalled();
		expect(control("Save changes"), "no way to save").toBeUndefined();
		expect(questions.getQuestion).toHaveBeenCalledWith(week3.id, newer.id);
	});
});
