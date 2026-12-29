import type { InstalledPlugin } from "@engageed/shared";
import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h, type PropType } from "vue";
import * as participantsApi from "../../../src/api/participants";
import * as questionsApi from "../../../src/api/questions";
import StudentQuestion from "../../../src/components/StudentQuestion.vue";
import { resetAuth, setUser } from "../../../src/stores/auth";
import { instructorComponents, studentComponents } from "../../fakePlugins";
import {
	heldReply,
	installedPlugin,
	loadEveryStylesheet,
	PLUGINS_LIST_URL,
	pluginsListResponse,
	refreshInstalledPlugins,
	servePlugin,
} from "../../installedPlugins";
import { mcqQuestion, type MockedAxios, mountRoute, settle, stubVisualViewport, uuid, vuetify, week3 } from "../../questions";
import { httpError, instructor } from "../../utils";

// F15, slice web (ADR-016): a page can show a question of an installed type
// before it has read the installed list. While the list is being read, such
// a question shows as loading, never as one whose type isn't installed; once
// the list has it, the question shows as its type, and once the list has
// been read without it, as not installed. A type whose web code failed to
// load says it could not be loaded, and every other question shows as usual
// (B4). Plugins' web code is served by `vi.mock` on its file's path; the API
// modules are mocked, as the shared contract does not know these types.

vi.mock("../../../src/api/questions", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/api/questions")>();
	return { ...actual, listQuestions: vi.fn() };
});

vi.mock("../../../src/api/participants", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/api/participants")>();
	return { ...actual, currentQuestion: vi.fn() };
});

vi.mock("/plugins/org.example.late/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.late"));
vi.mock("/plugins/org.example.failing/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.failing"));

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;
const questions = vi.mocked(questionsApi);
const participants = vi.mocked(participantsApi);

const LATE = "org.example.late";
const FAILING = "org.example.failing";

const LateSummary = defineComponent({
	props: { question: { type: Object as PropType<{ id: string }>, required: true }, idPrefix: { type: String, required: true } },
	setup: (props) => () => h("p", { class: "late-summary" }, `Summary of ${props.question.id}`),
});

const LateAnswer = defineComponent({
	props: { question: { type: Object, required: true }, modelValue: { type: Object, default: null }, idPrefix: { type: String, required: true }, disabled: Boolean },
	setup: () => () => h("input", { "aria-label": "Your late answer" }),
});

/** What `GET /api/plugins` answers next. */
let listReply: () => Promise<unknown>;

function listing(digest: string, plugins: InstalledPlugin[]): () => Promise<unknown> {
	return () => pluginsListResponse({ digest, plugins });
}

/** Holds `GET /api/plugins` until the test answers it, and starts reading the list, as a page does on a new digest. */
function startReadingTheList() {
	const list = heldReply<unknown>();
	listReply = () => list.promise;
	const reading = refreshInstalledPlugins();
	return {
		async answer(digest: string, plugins: InstalledPlugin[]) {
			list.resolve(await pluginsListResponse({ digest, plugins }));
			await reading;
			await settle();
		},
	};
}

function storedQuestion(type: string, n: number) {
	return {
		id: uuid(7000 + n),
		collectionId: week3.id,
		type,
		position: n - 1,
		prompt: `Prompt ${n}`,
		explanation: "",
		revealOnClose: false,
		hasResponses: false,
		inUse: false,
		createdAt: "2026-12-27T09:00:00.000Z",
		updatedAt: "2026-12-27T09:00:00.000Z",
		content: { answers: ["42"] },
	};
}

const items = () => [...document.querySelectorAll("#questions-list > li")];
const studentStatus = () => document.getElementById("student-question-status")?.textContent?.trim() ?? "";
const lateAnswerInput = () => [...document.querySelectorAll("input")].find((input) => input.getAttribute("aria-label") === "Your late answer");
const pageHeading = () => document.querySelector("h1")?.textContent?.trim() ?? "";

let wrapper: VueWrapper | undefined;
let stopLoadingStylesheets: (() => void) | undefined;

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
	listReply = listing("nothing", []);
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === `/api/collections/${week3.id}`) {
			return { status: 200, data: { collection: week3 } };
		}
		if (url === PLUGINS_LIST_URL) {
			return listReply();
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	servePlugin(LATE, {
		label: "Late",
		loaders: {
			loadStudentComponents: async () => studentComponents({ answer: LateAnswer }),
			loadInstructorComponents: async () => instructorComponents({ summary: LateSummary }),
		},
	});
	servePlugin(FAILING, { label: "Failing", fails: true });
	stopLoadingStylesheets = loadEveryStylesheet();
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
	wrapper?.unmount();
	wrapper = undefined;
	listReply = listing("nothing", []);
	const refresh = (await import("../../../src/question-types") as { refreshInstalledPlugins?: () => Promise<void> }).refreshInstalledPlugins;
	await refresh?.();
	stopLoadingStylesheets?.();
	stopLoadingStylesheets = undefined;
	vi.restoreAllMocks();
});

describe("the question list while the installed list loads", () => {
	test("shows a question of a type it does not know yet as loading, not as not installed, then as its type once the list has it", async () => {
		const reading = startReadingTheList();
		questions.listQuestions.mockResolvedValue([mcqQuestion(1), storedQuestion(LATE, 2)] as never);

		wrapper = await mountRoute(`/collections/${week3.id}`);

		expect(items()).toHaveLength(2);
		expect(items()[1].textContent).toContain("Loading");
		expect(items()[1].textContent).not.toMatch(/isn[’']t installed/);

		await reading.answer("with-late", [installedPlugin(LATE)]);

		expect(items()[1].textContent).toContain("Late");
		expect(items()[1].querySelector(".late-summary")?.textContent).toBe(`Summary of ${uuid(7002)}`);
		expect(items()[1].textContent).not.toContain("Loading");
		expect(items()[1].textContent).not.toMatch(/isn[’']t installed/);
	});

	test("shows it as not installed once the list has been read without it", async () => {
		const reading = startReadingTheList();
		questions.listQuestions.mockResolvedValue([storedQuestion(LATE, 1)] as never);

		wrapper = await mountRoute(`/collections/${week3.id}`);
		await reading.answer("without-late", []);

		expect(items()[0].textContent).toMatch(/This question type isn[’']t installed\./);
		expect(items()[0].textContent).not.toContain("Loading");
	});

	test("says a question whose type's web code failed to load could not be loaded, and shows the other questions as usual (B4)", async () => {
		listReply = listing("with-failing", [installedPlugin(FAILING)]);
		await refreshInstalledPlugins();
		questions.listQuestions.mockResolvedValue([mcqQuestion(1), storedQuestion(FAILING, 2)] as never);

		wrapper = await mountRoute(`/collections/${week3.id}`);

		expect(items()).toHaveLength(2);
		expect(items()[1].textContent).toContain("could not be loaded");
		expect(items()[1].textContent).not.toContain("Loading");
		expect(items()[0].textContent, "the multiple-choice question's summary").toContain("Right 1");
		expect(items()[0].textContent).not.toContain("could not be loaded");
	});
});

describe("the editor while the installed list loads", () => {
	test("waits for the list before opening a new question of an installed type, rather than saying the type is unknown", async () => {
		const reading = startReadingTheList();

		wrapper = await mountRoute(`/collections/${week3.id}/questions/new?type=${LATE}`);

		expect(pageHeading()).not.toBe("Unknown question type");

		await reading.answer("with-late", [installedPlugin(LATE)]);

		expect(pageHeading()).toBe("New late question");
	});
});

describe("the student's question while the installed list loads", () => {
	function mountStudentQuestion(questionId: string) {
		wrapper = mount(StudentQuestion, {
			props: { openQuestionId: questionId, phase: "open", answerRevealed: false, title: "Week 3 quiz", name: "Sam" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
	}

	test("says the question is loading, not that it can't be shown, then shows the type's answer once the list has it", async () => {
		const reading = startReadingTheList();
		const question = { id: uuid(7101), type: LATE, prompt: "Late prompt", content: {} };
		participants.currentQuestion.mockResolvedValue({ question, phase: "open", answer: null, feedback: null } as never);

		mountStudentQuestion(question.id);
		await settle();

		expect(studentStatus()).toBe("Loading the question…");
		expect(lateAnswerInput()).toBeUndefined();

		await reading.answer("with-late", [installedPlugin(LATE)]);

		expect(lateAnswerInput()).toBeDefined();
		expect(studentStatus()).toBe("A new question is open.");
	});

	test("says a question whose type's web code failed to load can't be shown, rather than loading for ever (B4)", async () => {
		listReply = listing("with-failing", [installedPlugin(FAILING)]);
		await refreshInstalledPlugins();
		const question = { id: uuid(7102), type: FAILING, prompt: "Failing prompt", content: {} };
		participants.currentQuestion.mockResolvedValue({ question, phase: "open", answer: null, feedback: null } as never);

		mountStudentQuestion(question.id);
		await settle();

		const said = [studentStatus(), ...[...document.querySelectorAll("[role=alert]")].map((alert) => alert.textContent?.trim() ?? "")];
		expect(said.some((text) => text === "This question can’t be shown here." || text === "This question could not be shown. Reload the page to try again."), JSON.stringify(said)).toBe(true);
		expect(studentStatus()).not.toBe("Loading the question…");
		expect(document.getElementById("student-question-error"), "no error from the API or the contract").toBeNull();
	});
});
