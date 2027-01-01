import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h, type PropType } from "vue";
import * as questionsApi from "../../../src/api/questions";
import { resetAuth, setUser } from "../../../src/stores/auth";
import { bundledRegistry, heldEntry } from "../../bundledEntries";
import { instructorComponents, studentComponents } from "../../fakePlugins";
import { byId, click, type MockedAxios, mountRoute, settle, stubVisualViewport, week3 } from "../../questions";
import { httpError, instructor } from "../../utils";

// F18a, slice registry: the menu offers a bundled type before it has
// loaded, and picking it loads it, then opens the editor, which waits for
// the part instead of calling the type unknown.

vi.mock("../../../src/api/questions", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/api/questions")>();
	return { ...actual, listQuestions: vi.fn() };
});

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;
const questions = vi.mocked(questionsApi);

const TYPE = "org.example.bundled";

const HeldSummary = defineComponent({
	props: { question: { type: Object as PropType<{ id: string }>, required: true }, idPrefix: { type: String, required: true } },
	setup: (props) => () => h("p", { class: "held-summary" }, `Summary of ${props.question.id}`),
});

const HeldAnswer = defineComponent({
	props: { question: { type: Object, required: true }, modelValue: { type: Object, default: null }, idPrefix: { type: String, required: true }, disabled: Boolean },
	setup: () => () => h("input", { "aria-label": "Your held answer" }),
});

const pageHeading = () => document.querySelector("h1")?.textContent?.trim() ?? "";

let wrapper: VueWrapper | undefined;
let unregister: (() => void) | undefined;

function registerHeld() {
	const held = heldEntry(TYPE, "Held", {
		loadStudentComponents: async () => studentComponents({ answer: HeldAnswer }),
		loadInstructorComponents: async () => instructorComponents({ summary: HeldSummary }),
	});
	unregister = bundledRegistry().registerBundledQuestionType(held.entry);
	return held;
}

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
	questions.listQuestions.mockResolvedValue([]);
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === `/api/collections/${week3.id}`) {
			return { status: 200, data: { collection: week3 } };
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	unregister?.();
	unregister = undefined;
	vi.restoreAllMocks();
});

describe("the menu and the editor", () => {
	test("the menu offers a bundled type before it has loaded, and picking it loads it, then opens its editor", async () => {
		const held = registerHeld();
		wrapper = await mountRoute(`/collections/${week3.id}`);

		await click("add-question-btn");
		const link = byId<HTMLAnchorElement>(`add-question-${TYPE}`);
		expect(link.textContent).toContain("Held");
		expect(link.getAttribute("href")).toBe(`/collections/${week3.id}/questions/new?type=${TYPE}`);

		await click(link);
		expect(held.attempts(), "picking the type loads it").toBe(1);
		// The editor's page is a route of its own, imported when first visited, so the navigation takes longer than a settle.
		await vi.waitFor(() => expect(pageHeading(), "the editor's page has opened").not.toBe(week3.title));
		expect(pageHeading(), "the editor waits for the part").not.toBe("Unknown question type");

		held.succeed();
		await settle();
		await vi.waitFor(() => expect(pageHeading()).toBe("New held question"));
	});
});
