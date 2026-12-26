import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetAuth, setUser } from "../../../src/stores/auth";
import { type FakeMathfieldElement, mathFieldName, mathFieldNamed, mathFields, typeMaths } from "../../fakeMathLive";
import {
	accessibleName,
	click,
	mathsExpressionQuestion,
	type MathsExpressionFixture,
	type MockedAxios,
	mountRoute,
	router,
	settle,
	stubVisualViewport,
	type,
	week3,
} from "../../questions";
import { httpError, instructor } from "../../utils";
import { mathsExpressionContentInputSchema } from "@engageed/plugin-maths-expression";
import { maxGroupsSchema } from "@engageed/plugin-sdk/maths";

// F12 criterion 1, the web side: an instructor authors a "Maths expression"
// question in the editor. Written from the acceptance criteria and the shared
// contract (`mathsExpressionQuestionInputSchema`) before the web type exists.
//
// - "Add a question" offers "Maths expression", which opens "New maths
//   expression question".
// - Each accepted answer is typed in a maths input (MathInput, MathLive's
//   math-field) named "Accepted answer 1" to "Accepted answer 5"; there is one
//   to start with, "Add accepted answer" adds one up to five, and "Remove
//   accepted answer N" removes one down to one.
// - "Groups to show" is a whole number from 1 to 50, 10 for a new question.
// - Creating sends exactly { type: "io.github.m-messer.engageed.maths-expression", prompt, explanation,
//   revealOnClose, content: { acceptedAnswers, maxGroups } }; editing loads the
//   stored answers and groups.
// - The API checks each accepted answer on save: its 400 names the answer
//   ("accepted answer 2"), which the editor shows with focus moved to that
//   answer or to the message; its 503 (the checker is unavailable) says so,
//   asks to try again, and keeps everything typed.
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
const NEW_PAGE = `${COLLECTION_PAGE}/questions/new?type=io.github.m-messer.engageed.maths-expression`;
const LIST_URL = `/api/collections/${week3.id}/questions`;

/** The 400 the API sends for an accepted answer its checker cannot read (apps/api's `referenceUnreadable`). */
const UNREADABLE_SECOND = "The checker could not make sense of accepted answer 2. Check the maths and try again.";
/** The 503 the API sends for any unavailable dependency, the checker included. */
const UNAVAILABLE = "Service temporarily unavailable. Try again shortly.";

/** The contract's message for `content`, which the editor must show rather than send it. */
function contentMessage(content: unknown): string {
	const parsed = mathsExpressionContentInputSchema.safeParse(content);
	expect(parsed.success, "the case is invalid by the contract").toBe(false);
	return parsed.error?.issues[0]?.message ?? "";
}

let stored: MathsExpressionFixture[];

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

/** The accepted answers' maths fields, in page order. */
function acceptedFields(): FakeMathfieldElement[] {
	return mathFields().filter((field) => /^Accepted answer \d+$/.test(mathFieldName(field)));
}

/** Waits for the type's editor (loaded on demand) and MathLive to show the first accepted answer. */
async function editorReady() {
	await vi.waitFor(() => {
		expect(mathFieldNamed("Accepted answer 1"), "a maths field named \"Accepted answer 1\"").toBeDefined();
	}, { timeout: 5000, interval: 20 });
	await settle();
}

async function openEditor(path = NEW_PAGE) {
	wrapper = await mountRoute(path);
	await editorReady();
	return wrapper;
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

/** True when there is no usable button with this name: none at all, or only disabled ones. */
function noUsableButton(name: string): boolean {
	return buttonsNamed(name).every((button) => button.disabled || button.getAttribute("aria-disabled") === "true");
}

/** The text field with this accessible name (a textarea or an input; not Vuetify's hidden sizer). */
function fieldNamed<T extends HTMLInputElement | HTMLTextAreaElement>(name: string): T {
	const found = [...document.querySelectorAll<T>("input, textarea:not(.v-textarea__sizer)")].filter((field) => accessibleName(field) === name);
	expect(found, `one field named "${name}"`).toHaveLength(1);
	return found[0];
}

const promptField = () => fieldNamed<HTMLTextAreaElement>("Question");
const explanationField = () => fieldNamed<HTMLTextAreaElement>("Explanation (optional)");
const groupsField = () => fieldNamed<HTMLInputElement>("Groups to show");

function pageText(): string {
	return document.body.textContent?.replace(/\s+/g, " ") ?? "";
}

async function typeAccepted(index: number, latex: string) {
	typeMaths(acceptedFields()[index], latex);
	await settle();
}

/** Fills the prompt and the accepted answers, adding fields as needed. */
async function fill(prompt: string, accepted: string[]) {
	await type(promptField(), prompt);
	while (acceptedFields().length < accepted.length) {
		await click(buttonNamed("Add accepted answer"));
	}
	for (const [index, latex] of accepted.entries()) {
		await typeAccepted(index, latex);
	}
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

describe("criterion 1: an instructor adds a maths expression question", () => {
	test("Add a question offers Maths expression, which opens New maths expression question", async () => {
		wrapper = await mountRoute(COLLECTION_PAGE);

		// A button that opens a menu of the types once there is more than one; a link while there was only one.
		const add = [...document.querySelectorAll<HTMLElement>("a, button")].find((element) => accessibleName(element) === "Add a question");
		expect(add, "an \"Add a question\" control").toBeDefined();
		await click(add!);
		const item = [...document.querySelectorAll<HTMLElement>("a, [role=menuitem], [role=option]")]
			.find((element) => element.textContent?.trim() === "Maths expression");
		expect(item, "a \"Maths expression\" item in the add menu").toBeDefined();
		await click(item!);
		await editorReady();

		const heading = document.querySelector("h1");
		expect(heading?.textContent?.trim()).toBe("New maths expression question");
		expect(document.title).toBe("New maths expression question – EngageEd");
	});

	test("starts with one accepted answer in a maths input named \"Accepted answer 1\", and 10 groups to show", async () => {
		await openEditor();

		expect(acceptedFields().map(mathFieldName)).toEqual(["Accepted answer 1"]);
		expect(acceptedFields()[0].value).toBe("");
		expect(groupsField().value).toBe("10");
	});

	test("Add accepted answer adds a maths input numbered after the others, up to five, then no more", async () => {
		await openEditor();

		for (let count = 2; count <= 5; count++) {
			await click(buttonNamed("Add accepted answer"));
			expect(acceptedFields().map(mathFieldName)).toEqual(Array.from({ length: count }, (_, index) => `Accepted answer ${index + 1}`));
		}

		expect(noUsableButton("Add accepted answer"), "no way to add a sixth accepted answer").toBe(true);
	});

	test("Remove accepted answer N removes that answer and renumbers the rest, and the last one cannot be removed", async () => {
		await openEditor();
		expect(noUsableButton("Remove accepted answer 1"), "the only accepted answer cannot be removed").toBe(true);

		await fill("Simplify $x+x$.", ["2x", "x+x", "2\\cdot x"]);
		await click(buttonNamed("Remove accepted answer 2"));

		expect(acceptedFields().map((field) => [mathFieldName(field), field.value])).toEqual([
			["Accepted answer 1", "2x"],
			["Accepted answer 2", "2\\cdot x"],
		]);
		await click(buttonNamed("Remove accepted answer 2"));
		expect(acceptedFields().map((field) => field.value)).toEqual(["2x"]);
		expect(noUsableButton("Remove accepted answer 1")).toBe(true);
	});

	test("creating sends exactly { type, prompt, explanation, revealOnClose, content: { acceptedAnswers, maxGroups } } and returns to the list", async () => {
		const created = mathsExpressionQuestion(1, { prompt: "Simplify $x+x$.", content: { acceptedAnswers: ["2x", "x+x"], maxGroups: 7 } });
		mockedAxios.post.mockImplementationOnce(async () => {
			stored = [created];
			return { status: 201, data: { question: created } };
		});
		await openEditor();

		await fill("  Simplify $x+x$.  ", ["2x", "x+x"]);
		await type(groupsField(), "7");
		await type(explanationField(), "Collect like terms.");
		await save();

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		const [url, body] = mockedAxios.post.mock.calls[0];
		expect(url).toBe(LIST_URL);
		expect(body).toStrictEqual({
			type: "io.github.m-messer.engageed.maths-expression",
			prompt: "Simplify $x+x$.",
			explanation: "Collect like terms.",
			revealOnClose: false,
			content: { acceptedAnswers: ["2x", "x+x"], maxGroups: 7 },
		});
		await reachedCollectionPage();
		await vi.waitFor(() => expect(pageText()).toContain("Question 1 added."));
	});

	test.each([1, 50])("sends %i groups to show", async (groups) => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: mathsExpressionQuestion(1, { content: { maxGroups: groups } }) } });
		await openEditor();

		await fill("Simplify $x+x$.", ["2x"]);
		await type(groupsField(), String(groups));
		await save();

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		expect((mockedAxios.post.mock.calls[0][1] as { content: unknown }).content).toStrictEqual({ acceptedAnswers: ["2x"], maxGroups: groups });
	});

	test.each(["0", "51", "2.5"])("refuses %s groups to show with the contract's message, sending nothing", async (groups) => {
		await openEditor();

		await fill("Simplify $x+x$.", ["2x"]);
		await type(groupsField(), groups);
		await save();

		expect(mockedAxios.post).not.toHaveBeenCalled();
		const message = maxGroupsSchema.safeParse(Number(groups)).error?.issues[0]?.message ?? "";
		expect(message).not.toBe("");
		expect(pageText()).toContain(message);
	});

	test("refuses an empty accepted answer with the contract's message, sending nothing", async () => {
		await openEditor();

		await fill("Simplify $x+x$.", ["2x", ""]);
		await save();

		expect(mockedAxios.post).not.toHaveBeenCalled();
		expect(pageText()).toContain(contentMessage({ acceptedAnswers: ["2x", ""] }));
	});

	test("refuses the same accepted answer twice with the contract's message, sending nothing", async () => {
		await openEditor();

		await fill("Simplify $x+x$.", ["2x", "2x"]);
		await save();

		expect(mockedAxios.post).not.toHaveBeenCalled();
		expect(pageText()).toContain(contentMessage({ acceptedAnswers: ["2x", "2x"] }));
	});

	test("a 400 naming accepted answer 2 is shown, focus moves to that answer or to the message, and nothing typed is lost", async () => {
		mockedAxios.post.mockRejectedValueOnce(httpError(400, { error: UNREADABLE_SECOND }, LIST_URL));
		await openEditor();

		await fill("Simplify $x+x$.", ["2x", "\\frac{1}{"]);
		await save();

		expect(pageText()).toContain(UNREADABLE_SECOND);
		const focused = document.activeElement;
		expect(focused, "focus has moved off the page's body").not.toBe(document.body);
		const second = acceptedFields()[1];
		const onSecondAnswer = focused !== null && (focused === second || second.contains(focused));
		const onMessage = focused !== null && (focused.textContent ?? "").includes(UNREADABLE_SECOND) && !focused.contains(second);
		expect(onSecondAnswer || onMessage, `focus is on ${focused?.outerHTML.slice(0, 120)}`).toBe(true);
		expect(router.currentRoute.value.fullPath).toBe(NEW_PAGE);
		expect(promptField().value).toBe("Simplify $x+x$.");
		expect(acceptedFields().map((field) => field.value)).toEqual(["2x", "\\frac{1}{"]);
	});

	test("a 503 says the checker is unavailable and to try again, keeps the draft, and sending again sends the same question", async () => {
		mockedAxios.post.mockRejectedValueOnce(httpError(503, { error: UNAVAILABLE }, LIST_URL));
		await openEditor();

		await fill("Simplify $x+x$.", ["2x", "x+x"]);
		await type(groupsField(), "4");
		await save();

		const alerts = [...document.querySelectorAll("[role=alert]")].map((alert) => alert.textContent?.replace(/\s+/g, " ").trim() ?? "");
		expect(alerts.some((text) => /checker/i.test(text) && /try again/i.test(text)), `alerts: ${JSON.stringify(alerts)}`).toBe(true);
		expect(router.currentRoute.value.fullPath).toBe(NEW_PAGE);
		expect(promptField().value).toBe("Simplify $x+x$.");
		expect(acceptedFields().map((field) => field.value)).toEqual(["2x", "x+x"]);
		expect(groupsField().value).toBe("4");

		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: mathsExpressionQuestion(1) } });
		await save();

		expect(mockedAxios.post).toHaveBeenCalledTimes(2);
		expect(mockedAxios.post.mock.calls[1][1]).toStrictEqual(mockedAxios.post.mock.calls[0][1]);
		await reachedCollectionPage();
	});
});

describe("criterion 1: an instructor edits a maths expression question", () => {
	test("the editor loads the stored accepted answers and groups to show, and saving sends them back", async () => {
		const question = mathsExpressionQuestion(1, { prompt: "Expand $2(x+1)$.", content: { acceptedAnswers: ["2x+2", "2\\left(x+1\\right)"], maxGroups: 4 } });
		stored = [question];
		mockedAxios.put.mockImplementationOnce(async (_url: string, body: { prompt: string }) => ({ status: 200, data: { question: { ...question, prompt: body.prompt } } }));
		await openEditor(`${COLLECTION_PAGE}/questions/${question.id}`);

		expect(document.querySelector("h1")?.textContent?.trim()).toBe("Edit question 1");
		expect(acceptedFields().map((field) => [mathFieldName(field), field.value])).toEqual([
			["Accepted answer 1", "2x+2"],
			["Accepted answer 2", "2\\left(x+1\\right)"],
		]);
		expect(groupsField().value).toBe("4");

		await type(promptField(), "Expand $2(x+1)$ fully.");
		await save("Save changes");

		expect(mockedAxios.put).toHaveBeenCalledTimes(1);
		const [url, body] = mockedAxios.put.mock.calls[0];
		expect(url).toBe(`${LIST_URL}/${question.id}`);
		expect(body).toStrictEqual({
			type: "io.github.m-messer.engageed.maths-expression",
			prompt: "Expand $2(x+1)$ fully.",
			explanation: "",
			revealOnClose: false,
			content: { acceptedAnswers: ["2x+2", "2\\left(x+1\\right)"], maxGroups: 4 },
		});
		await reachedCollectionPage();
	});
});
