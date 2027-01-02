import { type HostKit, HOST_KIT, defineWebPlugin, type InstructorComponents, type StudentComponents } from "@engageed/plugin-sdk/web";
import { SHORT_TYPE, shortPlugin, type ShortTypes } from "@engageed/plugin-sdk/testing";
import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h, inject, type PropType } from "vue";
import { VTextField } from "vuetify/components";
import { z } from "zod";
import * as participantsApi from "../../../src/api/participants";
import * as questionsApi from "../../../src/api/questions";
import { questionTypes, registerQuestionType } from "../../../src/question-types";
import type { StudentWatchHandlers } from "../../../src/realtime/studentSocket";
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
import { httpError, instructor } from "../../utils";

// Proves the question-type seam on the plugin contract (ADR-015): a type the
// app has never seen, the SDK's third-party short answer plugin with a web
// part built here with `defineWebPlugin` and registered nowhere else, works
// in the question list and the editor shell without any change to their
// code, and on a student's phone: the student's shell shows its closed
// question read-only and, once the answer is revealed, the shared verdict,
// its own feedback component and the explanation (ADR-011). Its components
// come from its two loaders (the student's and the instructor's) and reach the app only through the host kit they
// inject: Markdown through the kit's RichText and field rules through the
// kit's zodRule. The shared contract does not know the type, so the API
// modules are mocked instead of parsing real responses.

vi.mock("../../../src/api/questions", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/api/questions")>();
	return { ...actual, listQuestions: vi.fn(), getQuestion: vi.fn(), createQuestion: vi.fn(), updateQuestion: vi.fn() };
});

vi.mock("../../../src/api/participants", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/api/participants")>();
	return { ...actual, currentQuestion: vi.fn() };
});

const live = vi.hoisted(() => ({
	watches: [] as { sessionId: string, handlers: StudentWatchHandlers }[],
}));

vi.mock("../../../src/realtime/studentSocket", () => ({
	watchAsStudent: (sessionId: string, handlers: StudentWatchHandlers) => {
		live.watches.push({ sessionId, handlers });
		return () => undefined;
	},
}));

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;
const api = vi.mocked(questionsApi);
const participants = vi.mocked(participantsApi);

type ShortContent = ShortTypes["Content"];

interface ShortQuestion {
	id: string
	collectionId: string
	type: typeof SHORT_TYPE
	position: number
	prompt: string
	explanation: string
	revealOnClose: boolean
	hasResponses: boolean
	inUse: boolean
	createdAt: string
	updatedAt: string
	content: ShortContent
}

interface ShortDraft { answer: string }

interface ShortStudentQuestion { id: string, type: typeof SHORT_TYPE, prompt: string, content: Record<string, never> }

interface ShortAnswerValue { type: typeof SHORT_TYPE, text: string }

/** The short-answer type's feedback: the shared verdict and explanation, and its own accepted answers. */
interface ShortFeedbackValue { type: typeof SHORT_TYPE, verdict: string, explanation: string, acceptedAnswers: string[] }

/** The host kit, as every plugin component reaches it: injected, never imported. */
function useHostKit(): HostKit {
	const kit = inject(HOST_KIT);
	if (!kit) {
		throw new Error("The app did not provide the host kit.");
	}
	return kit;
}

const ShortSummary = defineComponent({
	props: { question: { type: Object as PropType<ShortQuestion>, required: true }, idPrefix: { type: String, required: true } },
	setup: (props) => {
		const kit = useHostKit();
		return () => h("div", { class: "short-summary" }, [
			h(kit.components.RichText, { source: `Model answer: **${props.question.content.answers.join(", ")}**` }),
		]);
	},
});

/** The rule of the model answer field, which the editor turns into a field rule through the kit. */
const modelAnswerSchema = z.string().trim().min(1, "You must enter the model answer.");

const ShortEditor = defineComponent({
	props: {
		modelValue: { type: Object as PropType<ShortDraft>, required: true },
		idPrefix: { type: String, required: true },
		readonly: Boolean,
	},
	setup: (props) => {
		const kit = useHostKit();
		return () => h(VTextField, {
			"id": `${props.idPrefix}-answer`,
			"label": "Model answer",
			"modelValue": props.modelValue.answer,
			"onUpdate:modelValue": (value: string) => {
				// eslint-disable-next-line vue/no-mutating-props
				props.modelValue.answer = value;
			},
			"rules": [kit.zodRule(modelAnswerSchema)],
		});
	},
});

const ShortAnswer = defineComponent({
	props: {
		question: { type: Object as PropType<ShortStudentQuestion>, required: true },
		modelValue: { type: Object as PropType<ShortAnswerValue>, required: true },
		idPrefix: { type: String, required: true },
		disabled: Boolean,
	},
	emits: ["update:modelValue"],
	setup: (props, { emit }) => () => h("input", {
		"id": `${props.idPrefix}-short-answer`,
		"aria-label": "Your short answer",
		"value": props.modelValue.text,
		"disabled": props.disabled,
		"onInput": (event: Event) => emit("update:modelValue", { type: SHORT_TYPE, text: (event.target as HTMLInputElement).value }),
	}),
});

/** What the type shows of the right answer once it is revealed, beside the student's own. */
const ShortFeedback = defineComponent({
	props: {
		question: { type: Object as PropType<ShortStudentQuestion>, required: true },
		answer: { type: Object as PropType<ShortAnswerValue | null>, default: null },
		feedback: { type: Object as PropType<ShortFeedbackValue>, required: true },
		idPrefix: { type: String, required: true },
	},
	setup: (props) => () => h("p", { class: "short-feedback" }, `Model answer: ${props.feedback.acceptedAnswers.join(", ")}. You wrote: ${props.answer?.text ?? "nothing"}.`),
});

/** How many times the app has called each of the type's loaders in this file; plain counts, which mockReset leaves alone. */
let shortStudentLoads = 0;
let shortInstructorLoads = 0;

/** The type's student components, which the app gets only by calling `loadStudentComponents()`. */
async function loadShortStudent(): Promise<StudentComponents> {
	shortStudentLoads += 1;
	return { answer: ShortAnswer, feedback: ShortFeedback };
}

/** The type's instructor components, which the app gets only by calling `loadInstructorComponents()`. */
async function loadShortInstructor(): Promise<InstructorComponents> {
	shortInstructorLoads += 1;
	return {
		summary: ShortSummary,
		editor: ShortEditor,
		// Nor are its results: the session page's results shell has its own seam test.
		results: defineComponent({ setup: () => () => h("p", "Short answer results") }),
	};
}

/**
 * The SDK's short answer plugin with a web part. Its input schema also
 * refuses the answer "contradiction" as an issue with the question as a
 * whole, which no field rule catches.
 */
const short = defineWebPlugin<ShortTypes, ShortDraft>({
	manifest: shortPlugin.manifest,
	type: SHORT_TYPE,
	shared: {
		...shortPlugin.shared,
		schemas: {
			...shortPlugin.shared.schemas,
			contentInput: shortPlugin.shared.schemas.contentInput.refine(
				(content) => !content.answers.includes("contradiction"),
				{ message: "The answer contradicts the question." },
			),
		},
	},
	web: {
		label: "Short answer",
		noun: "short-answer question",
		emptyDraft: () => ({ answer: "" }),
		toDraft: (content) => ({ answer: content.answers[0] ?? "" }),
		toContent: (draft) => ({ answers: [draft.answer] }),
		emptyAnswer: () => ({ text: "" }),
		loadStudentComponents: loadShortStudent,
		loadInstructorComponents: loadShortInstructor,
	},
});

const shortQuestion: ShortQuestion = {
	id: uuid(5001),
	collectionId: week3.id,
	type: SHORT_TYPE,
	position: 1,
	prompt: "What is six times seven?",
	explanation: "",
	revealOnClose: false,
	hasResponses: false,
	inUse: false,
	createdAt: "2026-11-12T09:00:00.000Z",
	updatedAt: "2026-11-12T09:00:00.000Z",
	content: { answers: ["42"] },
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
	live.watches.length = 0;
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

const NEW_SHORT = `/collections/${week3.id}/questions/new?type=${SHORT_TYPE}`;

describe("a second question type, registered only in this test", () => {
	test("the list shows it with its own label and summary, which renders Markdown through the kit's RichText", async () => {
		wrapper = await mountRoute(`/collections/${week3.id}`);

		const items = [...document.querySelectorAll("#questions-list > li")];
		expect(items).toHaveLength(2);
		expect(items[0].textContent).toContain("Multiple choice");
		expect(items[1].textContent).toContain("Short answer");
		await vi.waitFor(() => expect(items[1].querySelector(".short-summary strong")?.textContent).toBe("42"), { timeout: 5000 });
		expect(items[1].querySelector(".short-summary")?.textContent?.trim()).toBe("Model answer: 42");
		expect(byId(`edit-question-${shortQuestion.id}`).getAttribute("href")).toBe(`/collections/${week3.id}/questions/${shortQuestion.id}`);
	});

	test("with several types, Add a question offers each of them, this one last", async () => {
		wrapper = await mountRoute(`/collections/${week3.id}`);

		await click("add-question-btn");
		const links = [...document.querySelectorAll<HTMLAnchorElement>("#add-question-menu a")];
		// The built-in types come first, in the registry's order, then the one registered here.
		expect(links.map((a) => [a.textContent?.trim(), a.getAttribute("href")])).toEqual(
			questionTypes().map((plugin) => [plugin.web.label, `/collections/${week3.id}/questions/new?type=${plugin.type}`]),
		);
		expect(links[0]?.textContent?.trim()).toBe("Multiple choice");
		expect(links.at(-1)?.textContent?.trim()).toBe("Short answer");
	});

	test("the editor shell renders its editor, validates its field with the kit's zodRule and sends its input", async () => {
		wrapper = await mountRoute(NEW_SHORT);

		expect(byId("question-editor-title").textContent).toContain("New short-answer question");
		expect(document.querySelector(".mcq-options")).toBeNull();

		await type("question-prompt", "What is six times seven?");
		await click("question-save");
		expect(api.createQuestion).not.toHaveBeenCalled();
		expect(document.activeElement?.id).toBe("question-answer");
		expect(document.body.textContent).toContain("You must enter the model answer.");

		await type("question-answer", " 42 ");
		await click("question-save");
		// The shell owns the explanation and the reveal-on-close setting, and sends the content its type's input schema gave back.
		expect(api.createQuestion).toHaveBeenCalledWith(week3.id, {
			type: SHORT_TYPE,
			prompt: "What is six times seven?",
			explanation: "",
			revealOnClose: false,
			content: { answers: ["42"] },
		});
	});

	test("the shell gives it the explanation field and the reveal-on-close checkbox too, as it owns them (ADR-011)", async () => {
		wrapper = await mountRoute(NEW_SHORT);

		const fields = [...document.querySelectorAll<HTMLTextAreaElement>("textarea:not(.v-textarea__sizer)")];
		expect(fields.map(accessibleName)).toContain("Explanation (optional)");
		const boxes = [...document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
		expect(boxes.map(accessibleName)).toContain("Reveal the answer when this question closes");
	});

	test("an issue with the question as a whole, from the type's schema, is shown and nothing is sent", async () => {
		wrapper = await mountRoute(NEW_SHORT);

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
		wrapper = await mountRoute(`/collections/${week3.id}/questions/new?type=org.example.essay`);

		expect(byId("question-editor-title").textContent).toContain("Unknown question type");
		expect(document.getElementById("question-editor-form")).toBeNull();
	});

	test("a question of a type nobody registered is listed as one that isn't installed, and cannot be edited (B5)", async () => {
		const essay = { ...shortQuestion, id: uuid(5002), type: "org.example.essay", position: 2, prompt: "Discuss." };
		api.listQuestions.mockResolvedValue([mcqQuestion(1), shortQuestion, essay] as never);

		wrapper = await mountRoute(`/collections/${week3.id}`);

		const items = [...document.querySelectorAll("#questions-list > li")];
		expect(items).toHaveLength(3);
		expect(items[2].textContent).toContain("Unknown question type");
		expect(items[2].textContent).toMatch(/This question type isn[’']t installed\./);
		expect(items[1].textContent).not.toMatch(/isn[’']t installed/);
		expect(byId(`edit-question-${essay.id}`).hasAttribute("href")).toBe(false);
	});

	test("its components are loaded once for the page, however many views show them", async () => {
		wrapper = await mountRoute(`/collections/${week3.id}`);
		wrapper.unmount();
		wrapper = await mountRoute(NEW_SHORT);
		wrapper.unmount();
		wrapper = await mountRoute(`/collections/${week3.id}/questions/${shortQuestion.id}`);

		expect(byId<HTMLInputElement>("question-answer").value).toBe("42");
		expect(shortInstructorLoads).toBe(1);
		expect(shortStudentLoads, "an instructor's views never fetch the student's components").toBe(0);
	});
});

describe("a second question type on a student's phone, registered only in this test", () => {
	const CODE = "K7PX3M";
	const SESSION_ID = "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35";
	const studentQuestion: ShortStudentQuestion = { id: shortQuestion.id, type: SHORT_TYPE, prompt: "What is six times seven?", content: {} };
	const ownAnswer: ShortAnswerValue = { type: SHORT_TYPE, text: "41" };
	const feedback: ShortFeedbackValue = { type: SHORT_TYPE, verdict: "partlyCorrect", explanation: "Six sevens make **forty-two**.", acceptedAnswers: ["42"] };

	/** The join page of a browser that joined, with the short question on screen closed, revealed or not. */
	async function mountClosed(revealed: boolean) {
		const state = {
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: studentQuestion.id,
			questionPhase: "closed",
			answerRevealed: revealed,
			resultsShown: false,
			updatedAt: "2026-11-26T10:00:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		};
		mockedAxios.get.mockImplementation(async (url: string) => {
			if (url === "/api/participants/me") {
				return {
					status: 200,
					data: { participant: { id: uuid(7001), displayName: "Sam" }, session: { ...state, joinCode: CODE, collectionTitle: week3.title } },
				};
			}
			throw httpError(404, { error: "Not found." }, url);
		});
		participants.currentQuestion.mockResolvedValue({
			question: studentQuestion,
			phase: "closed",
			answer: ownAnswer,
			feedback: revealed ? feedback : null,
		} as never);
		wrapper = await mountRoute(`/join/${CODE}`);
		await settle();
	}

	const pageText = () => document.body.textContent?.replace(/\s+/g, " ") ?? "";

	test("closed, the shell shows its answer component read-only with the student's answer, and no feedback yet", async () => {
		const instructorLoadsBefore = shortInstructorLoads;
		await mountClosed(false);
		expect(shortInstructorLoads, "a student's page never fetches the instructor's components").toBe(instructorLoadsBefore);

		const input = [...document.querySelectorAll<HTMLInputElement>("input")].find((el) => accessibleName(el) === "Your short answer");
		expect(input, "the type's answer component").toBeDefined();
		expect(input!.value).toBe("41");
		expect(input!.disabled).toBe(true);
		expect(document.querySelector(".short-feedback")).toBeNull();
		expect(pageText()).not.toContain("Partly correct");
	});

	test("revealed, the shell shows the shared verdict, the type's own feedback component and the explanation", async () => {
		await mountClosed(true);

		expect(document.querySelector(".short-feedback")?.textContent).toBe("Model answer: 42. You wrote: 41.");
		expect(pageText()).toContain("Partly correct");
		const headings = [...document.querySelectorAll("h1, h2, h3, h4, h5, h6")].map((el) => el.textContent?.trim());
		expect(headings).toContain("Explanation");
		await vi.waitFor(() => expect([...document.querySelectorAll("strong")].map((el) => el.textContent)).toContain("forty-two"), { timeout: 5000 });
		expect(pageText(), "the multiple-choice marks are the MCQ type's, not the shell's").not.toMatch(/Correct answer|Your choice/);
	});
});
