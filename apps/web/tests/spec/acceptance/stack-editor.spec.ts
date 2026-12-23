import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetAuth, setUser } from "../../../src/stores/auth";
import { type FakeMathfieldElement, mathFieldNamed, typeMaths } from "../../fakeMathLive";
import {
	accessibleName,
	click,
	type MockedAxios,
	mountRoute,
	router,
	settle,
	stackQuestion,
	type StackFixture,
	stubVisualViewport,
	type,
	week3,
} from "../../questions";
import { httpError, instructor } from "../../utils";
import { maxGroupsSchema } from "@engageed/plugin-sdk/maths";
import { type StackAnswerTest, stackContentInputSchema } from "@engageed/plugin-stack";

// F12, the web side of authoring a "STACK question" in the editor. Written
// from the acceptance criteria and the shared contract
// (`stackQuestionInputSchema`) before the web type exists, on the model of
// maths-expression-editor.spec.ts.
//
// - "Add a question" offers "STACK question", which opens "New STACK
//   question".
// - The teacher answer is typed in a maths input (MathInput, MathLive's
//   math-field) named "Teacher answer", empty for a new question.
// - The answer test is a group of radio buttons named "Answer test", one per
//   STACK answer test, in the contract's order, each labelled for an
//   instructor rather than with STACK's own name: "Equivalent" (AlgEquiv),
//   "Equal up to order" (EqualComAss), "Factorised" (FacForm) and "Expanded"
//   (Expanded). A radio's name starts with its label; anything after it, such
//   as a description, is left to the implementation. "Equivalent" is chosen
//   for a new question.
// - "Groups to show" is a whole number from 1 to 50, 10 for a new question.
// - Creating sends exactly { type: "io.github.m-messer.engageed.stack", prompt, explanation,
//   revealOnClose, content: { teacherAnswer, answerTest, maxGroups } };
//   editing loads the stored teacher answer, answer test and groups.
// - The API has STACK read the teacher answer on save: its 400 names "the
//   teacher answer", which the editor shows with focus moved to the teacher
//   answer or to the message; its 503 (the checker is unavailable) says so,
//   asks to try again, and keeps everything chosen and typed.
//
// Only the network (axios), MathLive (which does not run in jsdom) and the
// speech engine are stand-ins; the router, the editor shell and the type's
// editor are the app's own.

vi.mock("mathlive", async () => (await import("../../fakeMathLive")).fakeMathLiveModule());
vi.mock("@/content/speech", () => ({ speakMathml: vi.fn(async () => null) }));

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;

const COLLECTION_PAGE = `/collections/${week3.id}`;
const NEW_PAGE = `${COLLECTION_PAGE}/questions/new?type=io.github.m-messer.engageed.stack`;
const LIST_URL = `/api/collections/${week3.id}/questions`;

/** Each answer test's label in the editor, in the contract's order. */
const ANSWER_TEST_LABELS: [label: string, answerTest: StackAnswerTest][] = [
	["Equivalent", "AlgEquiv"],
	["Equal up to order", "EqualComAss"],
	["Factorised", "FacForm"],
	["Expanded", "Expanded"],
];

/** The 400 the API sends for a teacher answer STACK cannot read (apps/api's `referenceUnreadable`). */
const UNREADABLE = "The checker could not make sense of the teacher answer. Check the maths and try again.";
/** The 503 the API sends for any unavailable dependency, the checker included. */
const UNAVAILABLE = "Service temporarily unavailable. Try again shortly.";

/** The contract's message for `content`, which the editor must show rather than send it. */
function contentMessage(content: unknown): string {
	const parsed = stackContentInputSchema.safeParse(content);
	expect(parsed.success, "the case is invalid by the contract").toBe(false);
	return parsed.error?.issues[0]?.message ?? "";
}

let stored: StackFixture[];

function serve() {
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === `/api/collections/${week3.id}`) {
			return { status: 200, data: { collection: week3 } };
		}
		if (url === LIST_URL) {
			return { status: 200, data: { questions: stored } };
		}
		const one = stored.find((question) => url === `${LIST_URL}/${question.id}`);
		if (one) {
			return { status: 200, data: { question: one } };
		}
		if (url.startsWith(`${LIST_URL}/`)) {
			throw httpError(404, { error: "Question not found." }, url);
		}
		throw httpError(404, { error: "Collection not found." }, url);
	});
}

let wrapper: VueWrapper | undefined;

/** The teacher answer's maths field. */
function teacherField(): FakeMathfieldElement {
	const field = mathFieldNamed("Teacher answer");
	expect(field, "a maths field named \"Teacher answer\"").toBeDefined();
	return field!;
}

/** Waits for the type's editor (loaded on demand) and MathLive to show the teacher answer. */
async function editorReady() {
	await vi.waitFor(() => {
		expect(mathFieldNamed("Teacher answer"), "a maths field named \"Teacher answer\"").toBeDefined();
	}, { timeout: 5000, interval: 20 });
	await settle();
}

async function openEditor(path = NEW_PAGE) {
	wrapper = await mountRoute(path);
	await editorReady();
	return wrapper;
}

/** A radio group's name: its accessible name, or the legend of a fieldset. */
function groupName(group: Element): string {
	if (group.tagName === "FIELDSET") {
		return group.querySelector("legend")?.textContent?.trim() ?? "";
	}
	return accessibleName(group);
}

/** The radio buttons of the group named "Answer test", in page order. */
function answerTestRadios(): HTMLInputElement[] {
	const groups = [...document.querySelectorAll("[role=radiogroup], fieldset")].filter((group) => groupName(group) === "Answer test");
	expect(groups, "one group of radio buttons named \"Answer test\"").toHaveLength(1);
	return [...groups[0].querySelectorAll<HTMLInputElement>("input[type=radio]")];
}

/** Whether a radio's accessible name starts with `label` as a whole phrase. */
function radioIsLabelled(radio: HTMLInputElement, label: string): boolean {
	return new RegExp(`^${label}(?![A-Za-z])`).test(accessibleName(radio));
}

/** The answer test radio whose name starts with `label`. */
function answerTestRadio(label: string): HTMLInputElement {
	const found = answerTestRadios().filter((radio) => radioIsLabelled(radio, label));
	expect(found, `one answer test radio named "${label}"`).toHaveLength(1);
	return found[0];
}

/** The label of the answer test radio that is checked, or undefined when none is. */
function chosenAnswerTest(): string | undefined {
	const checked = answerTestRadios().filter((radio) => radio.checked);
	expect(checked.length, "at most one answer test is chosen").toBeLessThanOrEqual(1);
	if (checked.length === 0) {
		return undefined;
	}
	return ANSWER_TEST_LABELS.find(([label]) => radioIsLabelled(checked[0], label))?.[0];
}

async function chooseAnswerTest(label: string) {
	await click(answerTestRadio(label));
}

/** The enabled or disabled buttons with exactly this accessible name. */
function buttonsNamed(name: string): HTMLButtonElement[] {
	return [...document.querySelectorAll<HTMLButtonElement>("button")].filter((button) => accessibleName(button) === name);
}

function buttonNamed(name: string): HTMLButtonElement {
	const [button, ...others] = buttonsNamed(name);
	expect(button, `a button named "${name}"`).toBeDefined();
	expect(others).toHaveLength(0);
	return button;
}

/** The text field with this accessible name (a textarea or an input; not Vuetify's hidden sizer). */
function fieldNamed<Field extends HTMLInputElement | HTMLTextAreaElement>(name: string): Field {
	const found = [...document.querySelectorAll<Field>("input, textarea:not(.v-textarea__sizer)")].filter((field) => accessibleName(field) === name);
	expect(found, `one field named "${name}"`).toHaveLength(1);
	return found[0];
}

const promptField = () => fieldNamed<HTMLTextAreaElement>("Question");
const explanationField = () => fieldNamed<HTMLTextAreaElement>("Explanation (optional)");
const groupsField = () => fieldNamed<HTMLInputElement>("Groups to show");

function pageText(): string {
	return document.body.textContent?.replace(/\s+/g, " ") ?? "";
}

/** Fills the prompt and the teacher answer. */
async function fill(prompt: string, teacherAnswer: string) {
	await type(promptField(), prompt);
	typeMaths(teacherField(), teacherAnswer);
	await settle();
}

async function save(name = "Add question") {
	await click(buttonNamed(name));
	await settle();
}

async function reachedCollectionPage() {
	await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(COLLECTION_PAGE), { timeout: 5000 });
	await settle();
}

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
	stored = [];
	serve();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("an instructor adds a STACK question", () => {
	test("Add a question offers STACK question, which opens New STACK question", async () => {
		wrapper = await mountRoute(COLLECTION_PAGE);

		const add = [...document.querySelectorAll<HTMLElement>("a, button")].find((element) => accessibleName(element) === "Add a question");
		expect(add, "an \"Add a question\" control").toBeDefined();
		await click(add!);
		const item = [...document.querySelectorAll<HTMLElement>("a, [role=menuitem], [role=option]")]
			.find((element) => element.textContent?.trim() === "STACK question");
		expect(item, "a \"STACK question\" item in the add menu").toBeDefined();
		await click(item!);
		await editorReady();

		expect(document.querySelector("h1")?.textContent?.trim()).toBe("New STACK question");
		expect(document.title).toBe("New STACK question – EngageEd");
	});

	test("starts with an empty teacher answer in a maths input, the four answer tests with Equivalent chosen, and 10 groups to show", async () => {
		await openEditor();

		expect(teacherField().value).toBe("");
		expect(teacherField().readOnly).toBe(false);
		const radios = answerTestRadios();
		expect(radios).toHaveLength(ANSWER_TEST_LABELS.length);
		for (const [index, [label]] of ANSWER_TEST_LABELS.entries()) {
			expect(radioIsLabelled(radios[index], label), `radio ${index + 1} is "${label}", not "${accessibleName(radios[index])}"`).toBe(true);
		}
		expect(chosenAnswerTest()).toBe("Equivalent");
		expect(groupsField().value).toBe("10");
	});

	test("shows no STACK answer test by its STACK name", async () => {
		await openEditor();

		for (const name of ["AlgEquiv", "EqualComAss", "FacForm"]) {
			expect(pageText()).not.toContain(name);
		}
	});

	test("creating sends exactly { type, prompt, explanation, revealOnClose, content: { teacherAnswer, answerTest, maxGroups } } and returns to the list", async () => {
		const created = stackQuestion(1, { prompt: "Factorise $x^2-1$.", content: { teacherAnswer: "\\left(x-1\\right)\\left(x+1\\right)", answerTest: "FacForm", maxGroups: 7 } });
		mockedAxios.post.mockImplementationOnce(async () => {
			stored = [created];
			return { status: 201, data: { question: created } };
		});
		await openEditor();

		await fill("  Factorise $x^2-1$.  ", "\\left(x-1\\right)\\left(x+1\\right)");
		await chooseAnswerTest("Factorised");
		await type(groupsField(), "7");
		await type(explanationField(), "Difference of two squares.");
		await save();

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		const [url, body] = mockedAxios.post.mock.calls[0];
		expect(url).toBe(LIST_URL);
		expect(body).toStrictEqual({
			type: "io.github.m-messer.engageed.stack",
			prompt: "Factorise $x^2-1$.",
			explanation: "Difference of two squares.",
			revealOnClose: false,
			content: { teacherAnswer: "\\left(x-1\\right)\\left(x+1\\right)", answerTest: "FacForm", maxGroups: 7 },
		});
		await reachedCollectionPage();
		await vi.waitFor(() => expect(pageText()).toContain("Question 1 added."));
	});

	test.each(ANSWER_TEST_LABELS)("choosing \"%s\" sends the answer test %s", async (label, answerTest) => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: stackQuestion(1, { content: { answerTest } }) } });
		await openEditor();

		await fill("Write 2x plus 1.", "2x+1");
		await chooseAnswerTest(label);
		expect(chosenAnswerTest()).toBe(label);
		await save();

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		expect((mockedAxios.post.mock.calls[0][1] as { content: unknown }).content).toStrictEqual({ teacherAnswer: "2x+1", answerTest, maxGroups: 10 });
	});

	test.each([1, 50])("sends %i groups to show", async (groups) => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: stackQuestion(1, { content: { maxGroups: groups } }) } });
		await openEditor();

		await fill("Write 2x plus 1.", "2x+1");
		await type(groupsField(), String(groups));
		await save();

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		expect((mockedAxios.post.mock.calls[0][1] as { content: unknown }).content).toStrictEqual({ teacherAnswer: "2x+1", answerTest: "AlgEquiv", maxGroups: groups });
	});

	test.each(["0", "51", "2.5"])("refuses %s groups to show with the contract's message, sending nothing", async (groups) => {
		await openEditor();

		await fill("Write 2x plus 1.", "2x+1");
		await type(groupsField(), groups);
		await save();

		expect(mockedAxios.post).not.toHaveBeenCalled();
		const message = maxGroupsSchema.safeParse(Number(groups)).error?.issues[0]?.message ?? "";
		expect(message).not.toBe("");
		expect(pageText()).toContain(message);
	});

	test.each([["an empty", ""], ["a blank", "   "]])("refuses %s teacher answer with the contract's message, sending nothing", async (_name, teacherAnswer) => {
		await openEditor();

		await fill("Write 2x plus 1.", teacherAnswer);
		await save();

		expect(mockedAxios.post).not.toHaveBeenCalled();
		const message = contentMessage({ teacherAnswer, answerTest: "AlgEquiv" });
		expect(message).toBe("You must enter the teacher answer.");
		expect(pageText()).toContain(message);
	});

	test("a 400 naming the teacher answer is shown, focus moves to the teacher answer or the message, and nothing chosen or typed is lost", async () => {
		mockedAxios.post.mockRejectedValueOnce(httpError(400, { error: UNREADABLE }, LIST_URL));
		await openEditor();

		await fill("Solve for x.", "x=1");
		await chooseAnswerTest("Expanded");
		await save();

		expect(pageText()).toContain(UNREADABLE);
		const focused = document.activeElement;
		expect(focused, "focus has moved off the page's body").not.toBe(document.body);
		const teacher = teacherField();
		const onTeacherAnswer = focused !== null && (focused === teacher || teacher.contains(focused));
		const onMessage = focused !== null && (focused.textContent ?? "").includes(UNREADABLE) && !focused.contains(teacher);
		expect(onTeacherAnswer || onMessage, `focus is on ${focused?.outerHTML.slice(0, 120)}`).toBe(true);
		expect(router.currentRoute.value.fullPath).toBe(NEW_PAGE);
		expect(promptField().value).toBe("Solve for x.");
		expect(teacherField().value).toBe("x=1");
		expect(chosenAnswerTest()).toBe("Expanded");
	});

	test("a 503 says the checker is unavailable and to try again, keeps the draft, and sending again sends the same question", async () => {
		mockedAxios.post.mockRejectedValueOnce(httpError(503, { error: UNAVAILABLE }, LIST_URL));
		await openEditor();

		await fill("Write 2x plus 1.", "2x+1");
		await chooseAnswerTest("Equal up to order");
		await type(groupsField(), "4");
		await save();

		const alerts = [...document.querySelectorAll("[role=alert]")].map((alert) => alert.textContent?.replace(/\s+/g, " ").trim() ?? "");
		expect(alerts.some((text) => /checker/i.test(text) && /try again/i.test(text)), `alerts: ${JSON.stringify(alerts)}`).toBe(true);
		expect(router.currentRoute.value.fullPath).toBe(NEW_PAGE);
		expect(promptField().value).toBe("Write 2x plus 1.");
		expect(teacherField().value).toBe("2x+1");
		expect(chosenAnswerTest()).toBe("Equal up to order");
		expect(groupsField().value).toBe("4");

		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: stackQuestion(1) } });
		await save();

		expect(mockedAxios.post).toHaveBeenCalledTimes(2);
		expect(mockedAxios.post.mock.calls[1][1]).toStrictEqual(mockedAxios.post.mock.calls[0][1]);
		expect((mockedAxios.post.mock.calls[0][1] as { content: unknown }).content).toStrictEqual({ teacherAnswer: "2x+1", answerTest: "EqualComAss", maxGroups: 4 });
		await reachedCollectionPage();
	});
});

describe("an instructor edits a STACK question", () => {
	test("the editor loads the stored teacher answer, answer test and groups to show, and saving sends them back", async () => {
		const question = stackQuestion(1, { prompt: "Expand $(x+1)^2$.", content: { teacherAnswer: "x^2+2x+1", answerTest: "Expanded", maxGroups: 4 } });
		stored = [question];
		mockedAxios.put.mockImplementationOnce(async (_url: string, body: { prompt: string }) => ({ status: 200, data: { question: { ...question, prompt: body.prompt } } }));
		await openEditor(`${COLLECTION_PAGE}/questions/${question.id}`);

		expect(document.querySelector("h1")?.textContent?.trim()).toBe("Edit question 1");
		expect(teacherField().value).toBe("x^2+2x+1");
		expect(chosenAnswerTest()).toBe("Expanded");
		expect(groupsField().value).toBe("4");

		await type(promptField(), "Expand $(x+1)^2$ fully.");
		await save("Save changes");

		expect(mockedAxios.put).toHaveBeenCalledTimes(1);
		const [url, body] = mockedAxios.put.mock.calls[0];
		expect(url).toBe(`${LIST_URL}/${question.id}`);
		expect(body).toStrictEqual({
			type: "io.github.m-messer.engageed.stack",
			prompt: "Expand $(x+1)^2$ fully.",
			explanation: "",
			revealOnClose: false,
			content: { teacherAnswer: "x^2+2x+1", answerTest: "Expanded", maxGroups: 4 },
		});
		await reachedCollectionPage();
	});

	test("changing the teacher answer and the answer test sends the new ones", async () => {
		const question = stackQuestion(1, { content: { teacherAnswer: "2x+1", answerTest: "AlgEquiv", maxGroups: 10 } });
		stored = [question];
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { question } });
		await openEditor(`${COLLECTION_PAGE}/questions/${question.id}`);

		typeMaths(teacherField(), "1+2x");
		await settle();
		await chooseAnswerTest("Equal up to order");
		await save("Save changes");

		expect(mockedAxios.put).toHaveBeenCalledTimes(1);
		expect((mockedAxios.put.mock.calls[0][1] as { content: unknown }).content).toStrictEqual({ teacherAnswer: "1+2x", answerTest: "EqualComAss", maxGroups: 10 });
	});
});
