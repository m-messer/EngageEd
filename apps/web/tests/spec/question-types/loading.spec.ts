import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h, type PropType } from "vue";
import * as participantsApi from "../../../src/api/participants";
import * as questionsApi from "../../../src/api/questions";
import QuestionResults from "../../../src/components/QuestionResults.vue";
import StudentQuestion from "../../../src/components/StudentQuestion.vue";
import { preloadQuestionTypes, registerQuestionType } from "../../../src/question-types";
import { resetAuth, setUser } from "../../../src/stores/auth";
import { fakeWebPlugin, heldLoads, instructorComponents, studentComponents } from "../../fakePlugins";
import { byId, type MockedAxios, mountRoute, settle, stubVisualViewport, uuid, vuetify, week3 } from "../../questions";
import { deferred, httpError, instructor } from "../../utils";

// B2 (ADR-015): every component of a type comes from one of its web part's
// two loaders, each called at most once per type per page: the student's
// (answer, feedback) on a student's page, the instructor's (summary, editor,
// results) on an instructor's, and never the other role's. The shells render
// a type's components only once they have loaded. A type preloaded when the
// student joined shows on their page the moment its question arrives, with
// no loading state in between. Each test registers a type of its own, under
// a type no other test uses, whose loaders it finishes by hand. The API
// modules are mocked, as the shared contract does not know these types.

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

const Summary = defineComponent({
	props: { question: { type: Object as PropType<{ id: string }>, required: true }, idPrefix: { type: String, required: true } },
	setup: (props) => () => h("p", { class: "held-summary" }, `Summary of ${props.question.id}`),
});

const Editor = defineComponent({
	props: { modelValue: { type: Object, required: true }, idPrefix: { type: String, required: true }, readonly: Boolean },
	setup: (props) => () => h("input", { "id": `${props.idPrefix}-held`, "aria-label": "Held field" }),
});

const Answer = defineComponent({
	props: { question: { type: Object, required: true }, modelValue: { type: Object, default: null }, idPrefix: { type: String, required: true }, disabled: Boolean },
	setup: () => () => h("input", { "aria-label": "Your held answer" }),
});

const Results = defineComponent({
	props: { question: { type: Object, required: true }, results: { type: Object, required: true }, idPrefix: { type: String, required: true } },
	setup: () => () => h("p", { class: "held-results" }, "Held results"),
});

const heldStudentComponents = () => studentComponents({ answer: Answer });
const heldInstructorComponents = () => instructorComponents({ summary: Summary, editor: Editor, results: Results });

let unregister: (() => void) | undefined;
let wrapper: VueWrapper | undefined;

/** Registers a type of this test's own whose loaders the test finishes. */
function registerHeld(type: string) {
	const held = heldLoads();
	unregister = registerQuestionType(fakeWebPlugin(type, held.loaders, "Held"));
	return held;
}

function storedQuestion(type: string, n: number) {
	return {
		id: uuid(6000 + n),
		collectionId: week3.id,
		type,
		position: n - 1,
		prompt: `Prompt ${n}`,
		explanation: "",
		revealOnClose: false,
		hasResponses: false,
		inUse: false,
		createdAt: "2026-11-12T09:00:00.000Z",
		updatedAt: "2026-11-12T09:00:00.000Z",
		content: { answers: ["42"] },
	};
}

const answerInput = () => [...document.querySelectorAll("input")].find((input) => input.getAttribute("aria-label") === "Your held answer");
const studentStatus = () => document.getElementById("student-question-status")?.textContent?.trim() ?? "";

function mountStudentQuestion(questionId: string) {
	wrapper = mount(StudentQuestion, {
		props: { openQuestionId: questionId, phase: "open", answerRevealed: false, title: "Week 3 quiz", name: "Sam" },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
}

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
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	unregister?.();
	unregister = undefined;
});

describe("preloadQuestionTypes", () => {
	test("calls every registered type's loadStudentComponents() once, however often it runs, and never its loadInstructorComponents()", async () => {
		const first = heldLoads();
		const second = heldLoads();
		const removeFirst = registerQuestionType(fakeWebPlugin("org.example.preload-first", first.loaders));
		const removeSecond = registerQuestionType(fakeWebPlugin("org.example.preload-second", second.loaders));
		try {
			const preloading = preloadQuestionTypes();
			first.student.finish(heldStudentComponents());
			second.student.finish(heldStudentComponents());
			await preloading;
			await preloadQuestionTypes();

			expect(first.student.calls()).toBe(1);
			expect(second.student.calls()).toBe(1);
			expect(first.instructor.calls(), "a student's page never fetches the instructor's components").toBe(0);
			expect(second.instructor.calls(), "a student's page never fetches the instructor's components").toBe(0);
		} finally {
			removeFirst();
			removeSecond();
		}
	});
});

describe("the question list", () => {
	test("shows a type's summaries only once its instructor components have loaded, loading them once for every question of the type", async () => {
		const type = "org.example.held-list";
		const held = registerHeld(type);
		questions.listQuestions.mockResolvedValue([storedQuestion(type, 1), storedQuestion(type, 2)] as never);

		wrapper = await mountRoute(`/collections/${week3.id}`);

		const items = [...document.querySelectorAll("#questions-list > li")];
		expect(items).toHaveLength(2);
		expect(items[0].textContent, "the label is the web part's, there before loading").toContain("Held");
		expect(document.querySelectorAll(".held-summary")).toHaveLength(0);

		held.instructor.finish(heldInstructorComponents());
		await settle();

		expect([...document.querySelectorAll(".held-summary")].map((summary) => summary.textContent)).toEqual([
			`Summary of ${uuid(6001)}`,
			`Summary of ${uuid(6002)}`,
		]);
		expect(held.instructor.calls()).toBe(1);
		expect(held.student.calls(), "the list never fetches the student's components").toBe(0);
	});
});

describe("the editor shell", () => {
	test("shows a type's editor only once its instructor components have loaded", async () => {
		const type = "org.example.held-editor";
		const held = registerHeld(type);

		wrapper = await mountRoute(`/collections/${week3.id}/questions/new?type=${type}`);

		expect(byId("question-editor-title").textContent).toContain("New held question");
		expect(document.getElementById("question-held")).toBeNull();

		held.instructor.finish(heldInstructorComponents());
		await settle();

		expect(document.getElementById("question-held")).not.toBeNull();
		expect(held.instructor.calls()).toBe(1);
		expect(held.student.calls(), "the editor never fetches the student's components").toBe(0);
	});

	test("says so when a type's components cannot be loaded", async () => {
		const type = "org.example.held-broken";
		unregister = registerQuestionType(fakeWebPlugin(type, {
			loadInstructorComponents: async () => {
				throw new Error("Failed to fetch dynamically imported module");
			},
		}, "Broken"));

		wrapper = await mountRoute(`/collections/${week3.id}/questions/new?type=${type}`);
		await settle();

		const alerts = [...document.querySelectorAll("[role=alert]")].map((alert) => alert.textContent?.trim());
		expect(alerts).toContain("The editor for this question type could not be loaded. Reload the page to try again.");
	});
});

describe("the student's question", () => {
	test("shows a type's answer component only once its student components have loaded", async () => {
		const type = "org.example.held-answer";
		const held = registerHeld(type);
		const question = { id: uuid(6101), type, prompt: "Held prompt", content: {} };
		participants.currentQuestion.mockResolvedValue({ question, phase: "open", answer: null, feedback: null } as never);

		mountStudentQuestion(question.id);
		await settle();

		expect(answerInput()).toBeUndefined();

		held.student.finish(heldStudentComponents());
		await settle();

		expect(answerInput()).toBeDefined();
		expect(held.student.calls()).toBe(1);
		expect(held.instructor.calls(), "a student's page never fetches the instructor's components").toBe(0);
	});

	test("shows a type preloaded on joining the moment its question arrives, with no loading state in between", async () => {
		const type = "org.example.held-preloaded";
		const held = registerHeld(type);
		const preloading = preloadQuestionTypes();
		held.student.finish(heldStudentComponents());
		await preloading;
		const question = { id: uuid(6102), type, prompt: "Held prompt", content: {} };
		const reply = deferred();
		participants.currentQuestion.mockReturnValue(reply.promise as never);

		mountStudentQuestion(question.id);
		await settle();
		expect(studentStatus()).toBe("Loading the question…");

		reply.resolve({ question, phase: "open", answer: null, feedback: null });
		await flushPromises();

		expect(answerInput(), "the answer component shows with the question").toBeDefined();
		expect(studentStatus()).toBe("A new question is open.");
		expect(held.student.calls()).toBe(1);
		expect(held.instructor.calls()).toBe(0);
	});
});

describe("the results shell", () => {
	test("shows a type's results component only once its instructor components have loaded", async () => {
		const type = "org.example.held-results";
		const held = registerHeld(type);
		const question = storedQuestion(type, 1);
		const results = { sessionId: uuid(900), questionId: question.id, version: 1, responseCount: 3, type, answers: [] };

		wrapper = mount(QuestionResults, {
			// The results of a type the shared contract does not know.
			props: { question, number: 1, open: true, results: results as never, loading: false, error: "" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
		await settle();

		expect(document.querySelector(".held-results")).toBeNull();

		held.instructor.finish(heldInstructorComponents());
		await settle();

		expect(document.querySelector(".held-results")?.textContent).toBe("Held results");
		expect(held.instructor.calls()).toBe(1);
		expect(held.student.calls(), "the results never fetch the student's components").toBe(0);
	});
});
