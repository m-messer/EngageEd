import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h, type PropType } from "vue";
import * as participantsApi from "../../../src/api/participants";
import * as questionsApi from "../../../src/api/questions";
import StudentQuestion from "../../../src/components/StudentQuestion.vue";
import { resetAuth, setUser } from "../../../src/stores/auth";
import { bundledRegistry, heldEntry } from "../../bundledEntries";
import { instructorComponents, studentComponents } from "../../fakePlugins";
import { mcqQuestion, type MockedAxios, mountRoute, settle, stubVisualViewport, uuid, vuetify, week3 } from "../../questions";
import { httpError, instructor } from "../../utils";

// F18a, slice shells: a bundled type that has not loaded is shown as
// loading, as an installed type still being read is, never as not
// installed; a bundled type that fails to load says it could not be loaded,
// and nothing else on the page breaks. The API modules are mocked, so each
// test asks for the load itself, as the calls that parse an API reply do.

vi.mock("../../../src/api/questions", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/api/questions")>();
	return { ...actual, listQuestions: vi.fn() };
});

vi.mock("../../../src/api/participants", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/api/participants")>();
	return { ...actual, currentQuestion: vi.fn() };
});

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;
const questions = vi.mocked(questionsApi);
const participants = vi.mocked(participantsApi);

const TYPE = "org.example.bundled";

const HeldSummary = defineComponent({
	props: { question: { type: Object as PropType<{ id: string }>, required: true }, idPrefix: { type: String, required: true } },
	setup: (props) => () => h("p", { class: "held-summary" }, `Summary of ${props.question.id}`),
});

const HeldAnswer = defineComponent({
	props: { question: { type: Object, required: true }, modelValue: { type: Object, default: null }, idPrefix: { type: String, required: true }, disabled: Boolean },
	setup: () => () => h("input", { "aria-label": "Your held answer" }),
});

const storedQuestion = (position: number) => ({ ...mcqQuestion(position), type: TYPE, content: { answers: ["42"] } });
const items = () => [...document.querySelectorAll("#questions-list > li")];
const studentStatus = () => document.getElementById("student-question-status")?.textContent?.trim() ?? "";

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


describe("the question list", () => {
	test("shows a question of a bundled type that has not loaded as loading, not as not installed, then as its type", async () => {
		const held = registerHeld();
		questions.listQuestions.mockResolvedValue([storedQuestion(1)] as never);

		wrapper = await mountRoute(`/collections/${week3.id}`);

		expect(items()[0].textContent).toContain("Loading");
		expect(items()[0].textContent).not.toMatch(/isn[’']t installed/);

		const loading = bundledRegistry().loadQuestionTypes([TYPE]);
		held.succeed();
		await loading;
		await settle();

		expect(items()[0].querySelector(".held-summary")?.textContent).toBe(`Summary of ${uuid(1001)}`);
		expect(items()[0].textContent).not.toContain("Loading");
	});

	test("says a question whose bundled type failed to load could not be loaded, and shows the other questions as usual", async () => {
		const held = registerHeld();
		questions.listQuestions.mockResolvedValue([mcqQuestion(1), storedQuestion(2)] as never);
		wrapper = await mountRoute(`/collections/${week3.id}`);

		const loading = bundledRegistry().loadQuestionTypes([TYPE]);
		held.fail();
		await loading;
		await settle();

		expect(items()[1].textContent).toContain("could not be loaded");
		expect(items()[1].textContent).not.toContain("Loading");
		expect(items()[0].textContent, "the multiple-choice question's summary").toContain("Right 1");
		expect(items()[0].textContent).not.toContain("could not be loaded");
	});

	test("labels a bundled type by its descriptor while it loads and once it has failed, never as unknown (F18a review)", async () => {
		const held = registerHeld();
		questions.listQuestions.mockResolvedValue([storedQuestion(1)] as never);
		wrapper = await mountRoute(`/collections/${week3.id}`);

		expect(items()[0].textContent, "while it loads").toContain("Held");
		expect(items()[0].textContent, "while it loads").not.toContain("Unknown question type");

		const loading = bundledRegistry().loadQuestionTypes([TYPE]);
		held.fail();
		await loading;
		await settle();

		expect(items()[0].textContent, "once it has failed").toContain("Held");
		expect(items()[0].textContent, "once it has failed").not.toContain("Unknown question type");
	});
});

describe("the student's question", () => {
	function mountStudentQuestion(questionId: string) {
		wrapper = mount(StudentQuestion, {
			props: { openQuestionId: questionId, phase: "open", answerRevealed: false, title: "Week 3 quiz", name: "Sam" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
	}
	const question = { id: uuid(7201), type: TYPE, prompt: "Held prompt", content: {} };
	const answerInput = () => [...document.querySelectorAll("input")].find((input) => input.getAttribute("aria-label") === "Your held answer");

	test("says the question is loading while its bundled type has not loaded, then shows its answer", async () => {
		const held = registerHeld();
		participants.currentQuestion.mockResolvedValue({ question, phase: "open", answer: null, feedback: null } as never);

		mountStudentQuestion(question.id);
		await settle();
		expect(studentStatus()).toBe("Loading the question…");
		expect(answerInput()).toBeUndefined();

		const loading = bundledRegistry().loadQuestionTypes([TYPE]);
		held.succeed();
		await loading;
		await settle();

		expect(answerInput()).toBeDefined();
		expect(studentStatus()).toBe("A new question is open.");
	});

	test("says the question can't be shown when its bundled type failed to load, rather than loading for ever", async () => {
		const held = registerHeld();
		participants.currentQuestion.mockResolvedValue({ question, phase: "open", answer: null, feedback: null } as never);
		mountStudentQuestion(question.id);
		await settle();

		const loading = bundledRegistry().loadQuestionTypes([TYPE]);
		held.fail();
		await loading;
		await settle();

		const said = [studentStatus(), ...[...document.querySelectorAll("[role=alert]")].map((alert) => alert.textContent?.trim() ?? "")];
		expect(said.some((text) => text === "This question can’t be shown here." || text === "This question could not be shown. Reload the page to try again."), JSON.stringify(said)).toBe(true);
		expect(studentStatus()).not.toBe("Loading the question…");
	});

	test("tells the student to reload when their question's bundled type failed to load (F18a review)", async () => {
		const held = registerHeld();
		participants.currentQuestion.mockResolvedValue({ question, phase: "open", answer: null, feedback: null } as never);
		mountStudentQuestion(question.id);
		await settle();

		const loading = bundledRegistry().loadQuestionTypes([TYPE]);
		held.fail();
		await loading;
		await settle();

		expect(studentStatus()).toBe("This question could not be shown. Reload the page to try again.");
	});
});
