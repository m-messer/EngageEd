import { flushPromises, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { QUESTION_EXPLANATION_MAX_LENGTH, questionExplanationSchema } from "@engageed/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetAuth, setUser } from "../../../src/stores/auth";
import {
	accessibleName,
	byId,
	click,
	description,
	mcqQuestion,
	type McqFixture,
	type MockedAxios,
	mountRoute,
	openDialog,
	router,
	settle,
	stubVisualViewport,
	week3,
} from "../../questions";
import { httpError, instructor } from "../../utils";

// Answer feedback, the instructor's editor (criterion 10, ADR-011), written
// from the acceptance criteria and packages/shared/src/questions/base.ts
// before any implementation. The editor shell, not a question type, owns two
// new fields that every question has:
//
// - a multiline field named "Explanation (optional)", with a live preview
//   below it like the prompt's: a group named "Preview of the explanation",
//   rendered by the RichText a student sees, and absent while the field is
//   blank;
// - a checkbox named "Reveal the answer when this question closes".
//
// Both load from the stored question when editing and are always sent, on
// create and on PUT (a PUT replaces the whole question). An explanation over
// the shared limit is refused with the shared schema's message.

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;

const COLLECTION_PAGE = `/collections/${week3.id}`;
const NEW_PAGE = `${COLLECTION_PAGE}/questions/new?type=io.github.m-messer.engageed.mcq`;
const LIST_URL = `/api/collections/${week3.id}/questions`;

const EXPLANATION_LABEL = "Explanation (optional)";
const EXPLANATION_PREVIEW = "Preview of the explanation";
const REVEAL_LABEL = "Reveal the answer when this question closes";

/** The shared schema's message for an explanation over the limit. */
const TOO_LONG = (() => {
	const result = questionExplanationSchema.safeParse("x".repeat(QUESTION_EXPLANATION_MAX_LENGTH + 1));
	if (result.success) {
		throw new Error("the shared schema accepts an explanation over the limit");
	}
	return result.error.issues[0].message;
})();

/** What the fake server holds: the collection's questions, also served one by one. */
let stored: McqFixture[];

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

/** The editor's text fields. */
function textFields(): HTMLTextAreaElement[] {
	return [...document.querySelectorAll<HTMLTextAreaElement>("textarea:not(.v-textarea__sizer)")];
}

function queryField(name: string): HTMLTextAreaElement | undefined {
	return textFields().find((candidate) => accessibleName(candidate) === name);
}

function fieldNamed(name: string): HTMLTextAreaElement {
	const field = queryField(name);
	if (!field) {
		throw new Error(`no multiline field named ${name}; have: ${textFields().map((candidate) => JSON.stringify(accessibleName(candidate))).join(", ")}`);
	}
	return field;
}

const promptField = () => fieldNamed("Question");
const optionField = (number: number) => fieldNamed(`Option ${number}`);
const explanationField = () => fieldNamed(EXPLANATION_LABEL);

function checkboxes(): HTMLInputElement[] {
	return [...document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
}

function revealBox(): HTMLInputElement {
	const box = checkboxes().find((candidate) => accessibleName(candidate) === REVEAL_LABEL);
	if (!box) {
		throw new Error(`no checkbox named ${REVEAL_LABEL}; have: ${checkboxes().map((candidate) => JSON.stringify(accessibleName(candidate))).join(", ")}`);
	}
	return box;
}

/** A preview, found by its role and accessible name, or null when there is none. */
function preview(name: string): HTMLElement | null {
	return [...document.querySelectorAll<HTMLElement>("[role='group']")].find((group) => accessibleName(group) === name) ?? null;
}

async function openEditor(path = NEW_PAGE) {
	wrapper = await mountRoute(path);
	// The type's editor is loaded on demand; its first load in a worker takes a moment.
	await vi.waitFor(() => {
		expect(textFields().some((field) => accessibleName(field) === "Option 1")).toBe(true);
	}, { timeout: 5000 });
	await settle();
	return wrapper;
}

/** Types as a user would (sets the value and fires `input`). */
async function typeInto(field: HTMLTextAreaElement, value: string) {
	field.value = value;
	field.dispatchEvent(new Event("input", { bubbles: true }));
	await settle();
}

async function fillValidQuestion() {
	await typeInto(promptField(), "Which planet is largest?");
	await typeInto(optionField(1), "Jupiter");
	await typeInto(optionField(2), "Mars");
}

async function save() {
	await click(byId("question-save"));
	await settle();
}

/** Whether `later` comes after `earlier` in document order. */
function follows(later: Element, earlier: Element): boolean {
	return (earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

describe("criterion 10: the editor's explanation field", () => {
	test("a new question has an empty multiline field named \"Explanation (optional)\" after the prompt, and no preview while it is blank", async () => {
		await openEditor();

		const field = explanationField();
		expect(field.tagName).toBe("TEXTAREA");
		expect(field.value).toBe("");
		expect(follows(field, promptField()), "the explanation field comes after the prompt field").toBe(true);
		expect(preview(EXPLANATION_PREVIEW)).toBeNull();

		await typeInto(field, "   \n  ");
		await new Promise((resolve) => setTimeout(resolve, 400));
		await flushPromises();
		expect(preview(EXPLANATION_PREVIEW), "white space alone has no preview").toBeNull();
	});

	test("shows a live preview of the explanation's Markdown and maths below the field, rendered as the student will see it", async () => {
		await openEditor();

		await typeInto(explanationField(), "**Jupiter** is the largest, with $r \\approx 11 r_E$.");

		await vi.waitFor(() => expect(preview(EXPLANATION_PREVIEW), `a group named "${EXPLANATION_PREVIEW}"`).not.toBeNull(), { timeout: 5000 });
		const shown = preview(EXPLANATION_PREVIEW)!;
		expect(shown.querySelector("strong")?.textContent).toBe("Jupiter");
		await vi.waitFor(() => expect(shown.querySelector(".katex"), "the maths renders with KaTeX").not.toBeNull(), { timeout: 5000 });
		expect(shown.textContent).not.toContain("**");
		expect(follows(shown, explanationField()), "the preview follows the explanation field").toBe(true);
		expect(shown.getAttribute("tabindex"), "the preview is not a tab stop").toBeNull();
	});

	test("raw HTML in the explanation is previewed as text", async () => {
		await openEditor();

		await typeInto(explanationField(), "See <b>this</b> <img src=x onerror=\"window.__xss=1\">");

		await vi.waitFor(() => expect(preview(EXPLANATION_PREVIEW)).not.toBeNull(), { timeout: 5000 });
		const shown = preview(EXPLANATION_PREVIEW)!;
		expect(shown.textContent).toContain("<b>this</b>");
		expect(shown.querySelector("b, img, script")).toBeNull();
	});
});

describe("criterion 10: the reveal-on-close checkbox", () => {
	test("a new question has an unticked checkbox named \"Reveal the answer when this question closes\"", async () => {
		await openEditor();

		const box = revealBox();
		expect(box.checked).toBe(false);
		expect(box.disabled).toBe(false);
	});
});

describe("criterion 10: creating sends both fields", () => {
	test("left alone, they are sent as an empty explanation and no reveal on close", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: mcqQuestion(1) } });
		await openEditor();
		await fillValidQuestion();

		await save();

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		const [url, body] = mockedAxios.post.mock.calls[0];
		expect(url).toBe(LIST_URL);
		expect(body).toStrictEqual({
			type: "io.github.m-messer.engageed.mcq",
			prompt: "Which planet is largest?",
			explanation: "",
			revealOnClose: false,
			content: { allowMultiple: false, options: [{ text: "Jupiter", correct: false }, { text: "Mars", correct: false }] },
		});
	});

	test("filled in, the explanation is sent as typed (trimmed, line breaks kept) with revealOnClose true", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: mcqQuestion(1) } });
		await openEditor();
		await fillValidQuestion();

		await typeInto(explanationField(), "  Jupiter is **largest**.\r\nMars is smaller.  ");
		await click(revealBox());
		expect(revealBox().checked).toBe(true);
		await save();

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		const body = mockedAxios.post.mock.calls[0][1] as Record<string, unknown>;
		expect(body.explanation).toBe("Jupiter is **largest**.\nMars is smaller.");
		expect(body.revealOnClose).toBe(true);
		expect(body.prompt).toBe("Which planet is largest?");
	});

	test("an explanation of only spaces and blank lines is sent as \"\"", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: mcqQuestion(1) } });
		await openEditor();
		await fillValidQuestion();

		await typeInto(explanationField(), "  \n\n  ");
		await save();

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		expect((mockedAxios.post.mock.calls[0][1] as Record<string, unknown>).explanation).toBe("");
	});
});

describe("criterion 10: the explanation's length", () => {
	test("over the limit it is refused with the shared message on the field, with focus on it, and nothing is sent", async () => {
		await openEditor();
		await fillValidQuestion();

		await typeInto(explanationField(), "e".repeat(QUESTION_EXPLANATION_MAX_LENGTH + 1));
		await save();

		expect(mockedAxios.post).not.toHaveBeenCalled();
		expect(description(explanationField()), "the field is described by the shared message").toContain(TOO_LONG);
		expect(document.activeElement).toBe(explanationField());
	});

	test("exactly at the limit it is sent", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: mcqQuestion(1) } });
		await openEditor();
		await fillValidQuestion();

		await typeInto(explanationField(), "e".repeat(QUESTION_EXPLANATION_MAX_LENGTH));
		await save();

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		expect((mockedAxios.post.mock.calls[0][1] as Record<string, string>).explanation).toHaveLength(QUESTION_EXPLANATION_MAX_LENGTH);
	});
});

describe("criterion 10: editing", () => {
	const explained = mcqQuestion(2, {
		prompt: "Pick the primes",
		explanation: "Two is the only **even** prime.",
		revealOnClose: true,
	});
	const editPage = `${COLLECTION_PAGE}/questions/${explained.id}`;

	test("loads the stored explanation, its preview and the stored reveal-on-close", async () => {
		stored = [mcqQuestion(1), explained];
		await openEditor(editPage);

		expect(explanationField().value).toBe("Two is the only **even** prime.");
		expect(revealBox().checked).toBe(true);
		await vi.waitFor(() => expect(preview(EXPLANATION_PREVIEW)?.querySelector("strong")?.textContent).toBe("even"), { timeout: 5000 });
	});

	test("a question stored without either loads them empty and unticked", async () => {
		const plain = mcqQuestion(2, { prompt: "Pick the primes" });
		stored = [plain];
		await openEditor(`${COLLECTION_PAGE}/questions/${plain.id}`);

		expect(explanationField().value).toBe("");
		expect(revealBox().checked).toBe(false);
	});

	test("a PUT that changes only the prompt still sends the stored explanation and reveal-on-close", async () => {
		stored = [explained];
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { question: { ...explained, prompt: "Pick the primes!" } } });
		await openEditor(editPage);

		await typeInto(promptField(), "Pick the primes!");
		await save();

		expect(mockedAxios.put).toHaveBeenCalledTimes(1);
		const [url, body] = mockedAxios.put.mock.calls[0];
		expect(url).toBe(`${LIST_URL}/${explained.id}`);
		expect(body).toStrictEqual({
			type: "io.github.m-messer.engageed.mcq",
			prompt: "Pick the primes!",
			explanation: "Two is the only **even** prime.",
			revealOnClose: true,
			content: {
				allowMultiple: false,
				options: explained.content.options.map(({ id, text, correct }) => ({ id, text, correct })),
			},
		});
	});

	test("clearing the explanation and unticking the checkbox sends \"\" and false", async () => {
		stored = [explained];
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { question: { ...explained, explanation: "", revealOnClose: false } } });
		await openEditor(editPage);

		await typeInto(explanationField(), "");
		await click(revealBox());
		expect(revealBox().checked).toBe(false);
		await save();

		expect(mockedAxios.put).toHaveBeenCalledTimes(1);
		const body = mockedAxios.put.mock.calls[0][1] as Record<string, unknown>;
		expect(body.explanation).toBe("");
		expect(body.revealOnClose).toBe(false);
	});

	test("ticking only the checkbox is a change that can be saved", async () => {
		const plain = mcqQuestion(2, { prompt: "Pick the primes" });
		stored = [plain];
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { question: { ...plain, revealOnClose: true } } });
		await openEditor(`${COLLECTION_PAGE}/questions/${plain.id}`);

		await click(revealBox());
		await save();

		expect(mockedAxios.put).toHaveBeenCalledTimes(1);
		const body = mockedAxios.put.mock.calls[0][1] as Record<string, unknown>;
		expect(body.revealOnClose).toBe(true);
		expect(body.explanation).toBe("");
	});

	test("a question on screen in a live session shows neither field", async () => {
		stored = [{ ...explained, inUse: true }];
		wrapper = await mountRoute(editPage);
		await vi.waitFor(() => expect(document.body.textContent).toMatch(/live session/), { timeout: 5000 });
		await settle();

		expect(queryField(EXPLANATION_LABEL)).toBeUndefined();
		expect(checkboxes().some((box) => accessibleName(box) === REVEAL_LABEL)).toBe(false);
	});
});

describe("criterion 10: unsaved changes", () => {
	test("typing an explanation counts as a change: leaving asks first", async () => {
		await openEditor();
		await typeInto(explanationField(), "Because.");

		await click(byId("question-cancel"));

		expect(openDialog("question-discard-heading")).not.toBeNull();
		expect(router.currentRoute.value.fullPath).toBe(NEW_PAGE);
	});

	test("ticking reveal-on-close counts as a change: leaving asks first", async () => {
		await openEditor();
		await click(revealBox());

		await click(byId("question-cancel"));

		expect(openDialog("question-discard-heading")).not.toBeNull();
		expect(router.currentRoute.value.fullPath).toBe(NEW_PAGE);
	});

	test("a server error keeps the explanation and the checkbox as they were", async () => {
		mockedAxios.post.mockRejectedValueOnce(httpError(400, { error: TOO_LONG }, LIST_URL));
		await openEditor();
		await fillValidQuestion();
		await typeInto(explanationField(), "Because.");
		await click(revealBox());

		await save();

		expect(byId("question-server-error").textContent).toContain(TOO_LONG);
		expect(explanationField().value).toBe("Because.");
		expect(revealBox().checked).toBe(true);
	});
});
