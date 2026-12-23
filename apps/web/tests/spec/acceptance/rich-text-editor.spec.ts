import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import RichText from "../../../src/components/RichText.vue";
import { resetAuth, setUser } from "../../../src/stores/auth";
import {
	accessibleName,
	byId,
	click,
	mcqQuestion,
	type McqFixture,
	type MockedAxios,
	mountRoute,
	router,
	settle,
	stubVisualViewport,
	uuid,
	vuetify,
	week3,
} from "../../questions";
import { httpError, instructor } from "../../utils";

// F9 editor slice (criterion 8): the question editor shows a live preview
// below the prompt and below each option, rendered by the same RichText a
// student sees (the prompt as full Markdown, an option as inline Markdown).
// It follows the author's typing after a short pause, not on every
// keystroke.
//
// Pinned here for the implementers:
// - Each preview is an element with role "group", named "Preview of the
//   question" for the prompt and "Preview of option N" for option N (by
//   aria-label or aria-labelledby). It is not a tab stop of its own (no
//   tabindex), and nothing about it is announced while the author types (no
//   aria-live, and no live role, on it, inside it or around it).
// - A field that is empty, or only white space, has no preview at all.
// - The preview updates on a trailing debounce: not while keystrokes keep
//   coming less than 80 ms apart, and within one second of the last one.
// - Its rendered markup is exactly what RichText renders for the same source.
//
// The debounce tests switch to fake timers once the editor has loaded, and
// use plain words, which look the same however RichText is loaded. The
// rendering tests wait, because KaTeX's spoken labels and Shiki load lazily.

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;

const COLLECTION_PAGE = `/collections/${week3.id}`;
const NEW_PAGE = `${COLLECTION_PAGE}/questions/new?type=io.github.m-messer.engageed.mcq`;
const LIST_URL = `/api/collections/${week3.id}/questions`;

const PROMPT_PREVIEW = "Preview of the question";
const optionPreviewName = (number: number) => `Preview of option ${number}`;

/** Inline maths, display maths and a Python block, as the F9 Playwright spec types them. */
const MATHS_PROMPT = [
	"If $x^2 = 4$, which of these is a value of $x$?",
	"",
	"$$\\frac{1}{2}$$",
	"",
	"```python",
	"print(2 + 2)",
	"```",
].join("\n");

/** Raw HTML typed into a prompt: the preview, like the student, shows it as text. */
const HTML_PROMPT = "Is <b>this</b> bold? <img src=x onerror=\"window.__xss=1\"> and $y$";

const ROOT_OPTION = "$\\sqrt{2}$";
const CODE_OPTION = "`code` and **bold**";
const DISPLAY_OPTION = "$$x + 1$$";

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
let standalone: VueWrapper | undefined;

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
	stored = [];
	serve();
});

afterEach(() => {
	vi.useRealTimers();
	wrapper?.unmount();
	wrapper = undefined;
	standalone?.unmount();
	standalone = undefined;
});

/** The editor's text fields, found by their labels. */
function textFields(): HTMLTextAreaElement[] {
	return [...document.querySelectorAll<HTMLTextAreaElement>("textarea:not(.v-textarea__sizer)")];
}

function fieldNamed(name: string): HTMLTextAreaElement {
	const field = textFields().find((candidate) => accessibleName(candidate) === name);
	if (!field) {
		throw new Error(`no field named ${name}; have: ${textFields().map((candidate) => JSON.stringify(accessibleName(candidate))).join(", ")}`);
	}
	return field;
}

const promptField = () => fieldNamed("Question");
const optionField = (number: number) => fieldNamed(`Option ${number}`);

/** A preview, found by its role and accessible name, or null when there is none. */
function preview(name: string): HTMLElement | null {
	return [...document.querySelectorAll<HTMLElement>("[role='group']")].find((group) => accessibleName(group) === name) ?? null;
}

const promptPreview = () => preview(PROMPT_PREVIEW);
const optionPreview = (number: number) => preview(optionPreviewName(number));

/** The text of a preview that must be showing by now. */
function shownText(name: string): string {
	const shown = preview(name);
	expect(shown, `a group named "${name}" is showing`).not.toBeNull();
	return shown!.textContent ?? "";
}

/** Every preview on the page, whatever it previews. */
function allPreviews(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("[role='group']")].filter((group) => accessibleName(group).startsWith("Preview of "));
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

/** Types as a user would, without letting any timer run, so a debounce has not fired yet. */
async function typeNow(field: HTMLTextAreaElement, value: string) {
	field.value = value;
	field.dispatchEvent(new Event("input", { bubbles: true }));
	await flushPromises();
}

/** Waits, with real timers, for rendered content that may load lazily. */
async function waitFor(check: () => void, timeout = 5_000) {
	await vi.waitFor(check, { timeout, interval: 20 });
}

async function waitForPreview(name: string): Promise<HTMLElement> {
	await waitFor(() => expect(preview(name), `a group named "${name}"`).not.toBeNull());
	return preview(name)!;
}

/** Whether `later` comes after `earlier` in document order. */
function follows(later: Element, earlier: Element): boolean {
	return (earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

/** The box around a display equation or code block, found by its role and name. */
function scrollBox(scope: Element, name: "Equation" | "Code"): HTMLElement | null {
	return [...scope.querySelectorAll<HTMLElement>("[role='group']")].find((box) => box.getAttribute("aria-label") === name) ?? null;
}

/** Options never contain block content: no paragraph, display box or code block. */
function expectInlineOnly(scope: Element) {
	expect(scope.querySelector("p, pre, .katex-display, [role='group']")).toBeNull();
}

/** Whether MathML a screen reader can reach (not inside an aria-hidden part) is inside the element. */
function hasReadableMathml(element: Element): boolean {
	return [...element.querySelectorAll("math")].some((math) => math.closest("[aria-hidden='true']") === null);
}

/** Mounts the student's renderer on its own, to compare the preview with. */
async function renderedByRichText(source: string, inline: boolean): Promise<HTMLElement> {
	standalone = mount(RichText, { props: { source, inline }, global: { plugins: [vuetify] }, attachTo: document.body });
	await flushPromises();
	return standalone.element as HTMLElement;
}

/**
 * The markup a preview shows, with the spoken labels left out: Speech Rule
 * Engine labels each formula a moment after it renders, so two renderings
 * of the same source can differ only in whether a label has arrived yet.
 */
function markupWithoutSpeech(element: Element): string {
	const copy = element.cloneNode(true) as Element;
	for (const math of copy.querySelectorAll("math")) {
		math.removeAttribute("aria-label");
	}
	return copy.innerHTML;
}

/** The innermost element inside `scope` whose markup, spoken labels aside, is exactly `markup`, or null. */
function elementWithMarkup(scope: Element, markup: string): Element | null {
	const candidates = [scope, ...scope.querySelectorAll("*")];
	return candidates.reverse().find((candidate) => markupWithoutSpeech(candidate) === markup) ?? null;
}

describe("the prompt's preview", () => {
	test("renders the prompt's inline and display maths and its Python block, below the prompt field and above the options", async () => {
		await openEditor();

		await typeNow(promptField(), MATHS_PROMPT);

		const shown = await waitForPreview(PROMPT_PREVIEW);
		await waitFor(() => expect(shown.querySelector(".katex"), "inline maths renders with KaTeX").not.toBeNull());
		expect(hasReadableMathml(shown), "the maths carry MathML for screen readers").toBe(true);
		const equation = scrollBox(shown, "Equation");
		expect(equation, "display maths sits in an Equation box, as the student sees it").not.toBeNull();
		expect(equation!.querySelector(".katex-display")).not.toBeNull();
		await waitFor(() => expect(scrollBox(shown, "Code")?.querySelector("pre.shiki"), "the Python block is highlighted").not.toBeNull(), 10_000);
		expect(scrollBox(shown, "Code")!.textContent).toContain("print(2 + 2)");
		expect(shown.textContent, "no TeX delimiters are left as text").not.toContain("$$");
		expect(shown.textContent).not.toContain("```");
		expect(follows(shown, promptField()), "the preview follows the prompt field").toBe(true);
		expect(follows(optionField(1), shown), "and comes before the options").toBe(true);
	});

	test("shows raw HTML in the prompt as text, as the student sees it", async () => {
		await openEditor();

		await typeNow(promptField(), HTML_PROMPT);

		const shown = await waitForPreview(PROMPT_PREVIEW);
		await waitFor(() => expect(shown.querySelector(".katex"), "the rest of the prompt renders as Markdown").not.toBeNull());
		expect(shown.textContent).toContain("<b>this</b>");
		expect(shown.textContent).toContain("<img src=x onerror=\"window.__xss=1\">");
		expect(shown.querySelector("b, img, script")).toBeNull();
	});

	test("shows exactly the markup RichText renders for the same prompt", async () => {
		await openEditor();
		await typeNow(promptField(), MATHS_PROMPT);
		const shown = await waitForPreview(PROMPT_PREVIEW);
		const student = await renderedByRichText(MATHS_PROMPT, false);

		await waitFor(() => {
			expect(shown.querySelector("pre.shiki")).not.toBeNull();
			expect(student.querySelector("pre.shiki")).not.toBeNull();
		}, 10_000);

		expect(elementWithMarkup(shown, markupWithoutSpeech(student)), "the preview holds the student's rendering").not.toBeNull();
	});

	test("names its formulas with their spoken English, as the student's view does", async () => {
		await openEditor();

		await typeNow(promptField(), "Simplify $\\frac{1}{2} + \\frac{1}{2}$");

		const shown = await waitForPreview(PROMPT_PREVIEW);
		await waitFor(() => {
			const labels = [...shown.querySelectorAll(".katex-mathml math")].map((math) => math.getAttribute("aria-label") ?? "");
			expect(labels.length).toBeGreaterThan(0);
			expect(labels.every((label) => /half/i.test(label))).toBe(true);
		}, 12_000);
	}, 20_000);

	test("an existing question's prompt shows rendered as soon as the editor opens", async () => {
		const question = mcqQuestion(1, { prompt: MATHS_PROMPT });
		stored = [question];

		await openEditor(`${COLLECTION_PAGE}/questions/${question.id}`);

		const shown = await waitForPreview(PROMPT_PREVIEW);
		await waitFor(() => expect(scrollBox(shown, "Equation")?.querySelector(".katex-display")).not.toBeNull());
	});
});

describe("each option's preview", () => {
	test("renders the option's maths inline below its own field", async () => {
		await openEditor();

		await typeNow(optionField(1), ROOT_OPTION);
		await typeNow(optionField(2), CODE_OPTION);

		const first = await waitForPreview(optionPreviewName(1));
		const second = await waitForPreview(optionPreviewName(2));
		await waitFor(() => expect(first.querySelector(".katex"), "the square root renders with KaTeX").not.toBeNull());
		expect(hasReadableMathml(first)).toBe(true);
		expect(first.textContent).not.toContain(ROOT_OPTION);
		await waitFor(() => expect(second.querySelector("code")?.textContent).toBe("code"));
		expect(second.querySelector("strong")?.textContent).toBe("bold");
		expectInlineOnly(first);
		expectInlineOnly(second);
		expect(follows(first, optionField(1)), "option 1's preview follows its field").toBe(true);
		expect(follows(optionField(2), first), "and comes before option 2").toBe(true);
		expect(follows(second, optionField(2)), "option 2's preview follows its field").toBe(true);
	});

	test("renders display maths in an option inline, as the student's radio label does", async () => {
		await openEditor();

		await typeNow(optionField(1), DISPLAY_OPTION);

		const shown = await waitForPreview(optionPreviewName(1));
		await waitFor(() => expect(shown.querySelector(".katex")).not.toBeNull());
		expectInlineOnly(shown);
		expect(shown.textContent).not.toContain("$$");
	});

	test("shows exactly the markup RichText renders inline for the same option", async () => {
		await openEditor();
		await typeNow(optionField(1), ROOT_OPTION);
		const shown = await waitForPreview(optionPreviewName(1));
		await waitFor(() => expect(shown.querySelector(".katex")).not.toBeNull());

		const student = await renderedByRichText(ROOT_OPTION, true);

		expect(elementWithMarkup(shown, markupWithoutSpeech(student)), "the preview holds the student's inline rendering").not.toBeNull();
	});

	test("an empty option has no preview while its neighbour has one", async () => {
		await openEditor();

		await typeNow(optionField(1), ROOT_OPTION);
		await waitForPreview(optionPreviewName(1));

		expect(optionPreview(2)).toBeNull();
	});

	test("an added option gets its own preview once it has text", async () => {
		await openEditor();
		await click(byId("question-add-option"));

		await typeNow(optionField(3), ROOT_OPTION);

		const third = await waitForPreview(optionPreviewName(3));
		expect(follows(third, optionField(3))).toBe(true);
		await waitFor(() => expect(third.querySelector(".katex")).not.toBeNull());
	});

	test("after an option is removed, the previews move with their options and are renumbered", async () => {
		await openEditor();
		await click(byId("question-add-option"));
		await typeNow(optionField(1), "First choice");
		await typeNow(optionField(2), "Second choice");
		await typeNow(optionField(3), "Third choice");
		await waitForPreview(optionPreviewName(3));

		const removeFirst = [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => accessibleName(button) === "Remove option 1")!;
		await click(removeFirst);

		await waitFor(() => {
			expect(optionPreview(1)?.textContent).toContain("Second choice");
			expect(optionPreview(2)?.textContent).toContain("Third choice");
		});
		expect(optionPreview(3)).toBeNull();
		expect(allPreviews().some((group) => group.textContent?.includes("First choice"))).toBe(false);
	});

	test("an existing question's options show rendered as soon as the editor opens", async () => {
		const question = mcqQuestion(1, {
			content: {
				options: [
					{ id: uuid(2011), text: ROOT_OPTION, correct: true },
					{ id: uuid(2012), text: CODE_OPTION, correct: false },
				],
			},
		});
		stored = [question];

		await openEditor(`${COLLECTION_PAGE}/questions/${question.id}`);

		const first = await waitForPreview(optionPreviewName(1));
		await waitFor(() => expect(first.querySelector(".katex")).not.toBeNull());
		const second = await waitForPreview(optionPreviewName(2));
		expect(second.querySelector("code")?.textContent).toBe("code");
	});
});

describe("when the preview updates", () => {
	const PLAIN_WORDS = ["W", "Wh", "Whi", "Whic", "Which", "Which planet"];

	test("the preview does not change on the keystroke itself, and shows the text within a second", async () => {
		await openEditor();
		vi.useFakeTimers();

		await typeNow(promptField(), "Which planet is largest?");
		await vi.advanceTimersByTimeAsync(50);
		expect(promptPreview(), "no preview yet, a moment after typing").toBeNull();

		await vi.advanceTimersByTimeAsync(950);
		expect(shownText(PROMPT_PREVIEW)).toContain("Which planet is largest?");
	});

	test("while the author keeps typing the preview waits, then shows only the latest text", async () => {
		await openEditor();
		vi.useFakeTimers();

		for (const text of PLAIN_WORDS) {
			await typeNow(promptField(), text);
			await vi.advanceTimersByTimeAsync(80);
			expect(promptPreview(), `no preview while typing "${text}"`).toBeNull();
		}

		await vi.advanceTimersByTimeAsync(1000);
		expect(shownText(PROMPT_PREVIEW).trim()).toBe("Which planet");
	});

	test("an option's preview waits for a pause in typing too", async () => {
		await openEditor();
		vi.useFakeTimers();

		for (const text of PLAIN_WORDS) {
			await typeNow(optionField(1), text);
			await vi.advanceTimersByTimeAsync(80);
			expect(optionPreview(1), `no preview while typing "${text}"`).toBeNull();
		}

		await vi.advanceTimersByTimeAsync(1000);
		expect(shownText(optionPreviewName(1)).trim()).toBe("Which planet");
	});

	test("editing text that already has a preview replaces it after the pause, not before", async () => {
		await openEditor();
		vi.useFakeTimers();
		await typeNow(promptField(), "Which planet is largest?");
		await vi.advanceTimersByTimeAsync(1000);
		expect(shownText(PROMPT_PREVIEW)).toContain("Which planet is largest?");

		await typeNow(promptField(), "Which planet is smallest?");
		await vi.advanceTimersByTimeAsync(50);
		expect(shownText(PROMPT_PREVIEW), "the old text stays a moment").toContain("largest");

		await vi.advanceTimersByTimeAsync(950);
		expect(shownText(PROMPT_PREVIEW)).toContain("smallest");
		expect(shownText(PROMPT_PREVIEW)).not.toContain("largest");
	});
});

describe("an empty field", () => {
	test("a new question has no previews until something is typed, then only the typed field's", async () => {
		await openEditor();
		vi.useFakeTimers();

		await vi.advanceTimersByTimeAsync(1000);
		expect(allPreviews()).toEqual([]);

		await typeNow(promptField(), "Which planet is largest?");
		await vi.advanceTimersByTimeAsync(1000);

		expect(allPreviews().map((group) => accessibleName(group))).toEqual([PROMPT_PREVIEW]);
	});

	test("clearing the prompt removes its preview", async () => {
		await openEditor();
		vi.useFakeTimers();
		await typeNow(promptField(), "Which planet is largest?");
		await vi.advanceTimersByTimeAsync(1000);
		expect(promptPreview(), "a preview while the prompt has text").not.toBeNull();

		await typeNow(promptField(), "");
		await vi.advanceTimersByTimeAsync(1000);

		expect(promptPreview()).toBeNull();
	});

	test("a prompt or option of only white space has no preview", async () => {
		await openEditor();
		vi.useFakeTimers();
		await typeNow(promptField(), "Which planet is largest?");
		await typeNow(optionField(1), "Jupiter");
		await vi.advanceTimersByTimeAsync(1000);
		expect(allPreviews(), "previews while the fields have text").toHaveLength(2);

		await typeNow(promptField(), "   \n  ");
		await typeNow(optionField(1), "  ");
		await vi.advanceTimersByTimeAsync(1000);

		expect(allPreviews()).toEqual([]);
	});
});

describe("the preview and assistive technology", () => {
	async function openWithPreviews() {
		await openEditor();
		await typeNow(promptField(), MATHS_PROMPT);
		await typeNow(optionField(1), ROOT_OPTION);
		await waitForPreview(PROMPT_PREVIEW);
		await waitForPreview(optionPreviewName(1));
		return allPreviews();
	}

	test("each preview is a group named for what it previews", async () => {
		const previews = await openWithPreviews();

		expect(previews.map((group) => accessibleName(group))).toEqual([PROMPT_PREVIEW, optionPreviewName(1)]);
		for (const group of previews) {
			expect(group.getAttribute("role")).toBe("group");
		}
	});

	test("a preview is not a tab stop of its own", async () => {
		const previews = await openWithPreviews();

		for (const group of previews) {
			expect(group.hasAttribute("tabindex"), `${accessibleName(group)} has no tabindex`).toBe(false);
		}
	});

	test("nothing about a preview is announced as the author types", async () => {
		const previews = await openWithPreviews();
		const liveRoles = ["status", "alert", "log", "marquee", "timer"];
		const form = byId("question-editor-form");

		for (const group of previews) {
			const inside = [group, ...group.querySelectorAll("*")];
			const around: Element[] = [];
			for (let ancestor = group.parentElement; ancestor && ancestor !== form.parentElement; ancestor = ancestor.parentElement) {
				around.push(ancestor);
			}
			for (const element of [...inside, ...around]) {
				expect(element.hasAttribute("aria-live"), `${accessibleName(group)}: no aria-live on ${element.tagName}`).toBe(false);
				expect(liveRoles.includes(element.getAttribute("role") ?? ""), `${accessibleName(group)}: no live role on ${element.tagName}`).toBe(false);
			}
		}
	});
});

describe("the editor keeps its behaviour with previews showing", () => {
	test("saving sends the text as typed, not the rendered preview", async () => {
		const created = mcqQuestion(1, { prompt: MATHS_PROMPT });
		mockedAxios.post.mockImplementationOnce(async () => {
			stored = [created];
			return { status: 201, data: { question: created } };
		});
		await openEditor();
		await typeNow(promptField(), MATHS_PROMPT);
		await typeNow(optionField(1), ROOT_OPTION);
		await typeNow(optionField(2), CODE_OPTION);
		await waitForPreview(PROMPT_PREVIEW);
		await waitForPreview(optionPreviewName(2));

		await click(byId("question-save"));

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		expect(mockedAxios.post.mock.calls[0][1]).toStrictEqual({
			type: "io.github.m-messer.engageed.mcq",
			prompt: MATHS_PROMPT,
			explanation: "",
			revealOnClose: false,
			content: { allowMultiple: false, options: [{ text: ROOT_OPTION, correct: false }, { text: CODE_OPTION, correct: false }] },
		});
		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(COLLECTION_PAGE), { timeout: 5000 });
	});

	test("saving with an empty prompt still focuses the prompt field, not a preview, and sends nothing", async () => {
		await openEditor();
		await typeNow(optionField(1), ROOT_OPTION);
		await typeNow(optionField(2), CODE_OPTION);
		await waitForPreview(optionPreviewName(2));

		await click(byId("question-save"));

		expect(mockedAxios.post).not.toHaveBeenCalled();
		expect(document.activeElement).toBe(promptField());
	});
});
