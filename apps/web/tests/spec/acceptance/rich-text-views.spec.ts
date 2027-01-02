import type { StudentQuestionEnvelope as Question } from "@engageed/shared";
import type { McqResults as Results, McqStudentQuestion } from "@engageed/plugin-mcq";
import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import QuestionResults from "../../../src/components/QuestionResults.vue";
import StudentQuestion from "../../../src/components/StudentQuestion.vue";
import StudentWaiting from "../../../src/components/StudentWaiting.vue";
import { mcqWebPlugin } from "@engageed/plugin-mcq/web";
import { resetAuth, setUser } from "../../../src/stores/auth";
import { mcqQuestion, type MockedAxios, mountRoute, settle, stubVisualViewport, uuid, vuetify, week3 } from "../../questions";
import { httpError, instructor } from "../../utils";

const { answer: McqAnswer } = await mcqWebPlugin.web.loadStudentComponents();
const { results: McqResults, summary: McqSummary } = await mcqWebPlugin.web.loadInstructorComponents();

// F9 views slice: question text renders through RichText in every place it is
// shown, so maths and code look the same in the question list, on the session
// page, in the results and on the student's phone (criteria 1, 2, 3, 4 and 6).
// Prompts are full Markdown; an option is inline Markdown. The student's
// question keeps a short "Question" h1, because a prompt can now hold blocks,
// and the prompt beneath it keeps its id, takes focus and names the answers.
// A display name is never Markdown and always shows literally (criterion 7).
// The student's view may load RichText lazily, so assertions there wait.

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

vi.mock("../../../src/realtime/sessionSocket", () => ({
	watchSession: () => () => undefined,
}));

vi.mock("qrcode", () => ({
	default: {
		toString: async () => "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
	},
}));

const mockedAxios = axios as unknown as MockedAxios;

/** A prompt with inline maths, display maths and a highlighted Python block. */
const MATHS_PROMPT = [
	"If $x^2 = 4$, which of these is a value of $x$?",
	"",
	"$$x = \\pm\\sqrt{4}$$",
	"",
	"```python",
	"print(2 + 2)",
	"```",
].join("\n");

/** Raw HTML typed into a prompt: it must show as text, never as elements. */
const HTML_PROMPT = "Is <b>this</b> bold? <img src=x onerror=\"window.__xss=1\"> and $y$";

const FRACTION = "$\\frac12$";
const CODE_OPTION = "`code`";
const BOLD_OPTION = "**bold** choice";

/** A display name made of HTML, Markdown and maths, which must show as typed. */
const LITERAL_NAME = "<b>$x$</b> **bold**";

const SESSION_ID = uuid(900);

const storedQuestion = mcqQuestion(1, {
	prompt: MATHS_PROMPT,
	content: {
		options: [
			{ id: uuid(2011), text: FRACTION, correct: true },
			{ id: uuid(2012), text: CODE_OPTION, correct: false },
			{ id: uuid(2013), text: BOLD_OPTION, correct: false },
		],
	},
});

function studentQuestion(prompt = MATHS_PROMPT, allowMultiple = false, id = uuid(1)): McqStudentQuestion {
	return {
		id,
		type: "io.github.m-messer.engageed.mcq",
		prompt,
		content: {
			allowMultiple,
			options: [
				{ id: uuid(11), text: FRACTION },
				{ id: uuid(12), text: CODE_OPTION },
				{ id: uuid(13), text: BOLD_OPTION },
			],
		},
	};
}

let wrapper: VueWrapper | undefined;

beforeEach(() => {
	document.body.innerHTML = "";
	mockedAxios.get.mockReset();
	mockedAxios.put.mockReset();
	resetAuth();
	setUser(instructor);
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

/** Waits for content that may come from a lazily loaded component. */
async function waitFor(check: () => void) {
	await settle();
	await vi.waitFor(check, { timeout: 5_000, interval: 20 });
}

/** The text a screen reader would read: leaves out aria-hidden parts and KaTeX's TeX annotation. */
function spokenText(element: Element): string {
	let text = "";
	for (const node of element.childNodes) {
		if (node.nodeType === Node.TEXT_NODE) {
			text += node.textContent ?? "";
		} else if (node instanceof Element && node.getAttribute("aria-hidden") !== "true" && node.tagName.toLowerCase() !== "annotation") {
			text += spokenText(node);
		}
	}
	return text;
}

/** Whether MathML a screen reader can reach (not inside an aria-hidden part) is inside the element. */
function hasReadableMathml(element: Element): boolean {
	return [...element.querySelectorAll("math")].some((math) => math.closest("[aria-hidden='true']") === null);
}

/**
 * The box around a display equation or code block, found by its role and
 * name. An equation's box adds the formula's speech once it has loaded
 * ("Equation: x squared"), so its name only has to start with the word.
 */
function scrollBox(scope: Element, name: "Equation" | "Code"): HTMLElement | null {
	return (
		[...scope.querySelectorAll<HTMLElement>("[role='group']")].find((box) => {
			const label = box.getAttribute("aria-label") ?? "";
			return label === name || label.startsWith(`${name}: `);
		}) ?? null
	);
}

/** Criteria 1, 2 and 6: the prompt's maths render with KaTeX and MathML, and its display maths and code sit in keyboard-reachable boxes. */
function expectRenderedPrompt(scope: Element) {
	expect(scope.querySelector(".katex"), "inline maths renders with KaTeX").not.toBeNull();
	expect(hasReadableMathml(scope), "the maths carry MathML for screen readers").toBe(true);
	const equation = scrollBox(scope, "Equation");
	expect(equation, "display maths sits in an Equation box").not.toBeNull();
	expect(equation!.querySelector(".katex-display")).not.toBeNull();
	expect(equation!.getAttribute("tabindex")).toBe("0");
	const code = scrollBox(scope, "Code");
	expect(code, "the Python block sits in a Code box").not.toBeNull();
	expect(code!.getAttribute("tabindex")).toBe("0");
	expect(code!.querySelector("pre code")?.textContent).toContain("print(2 + 2)");
	expect(scope.textContent, "no TeX delimiters are left as text").not.toContain("$$");
}

/** Criterion 4: typed HTML shows as its own text and makes no element. */
function expectLiteralHtml(scope: Element) {
	expect(scope.textContent).toContain("<b>this</b>");
	expect(scope.textContent).toContain("<img src=x onerror=\"window.__xss=1\">");
	expect(scope.querySelector("b, img")).toBeNull();
	expect(scope.querySelector(".katex"), "the rest of the prompt still renders as Markdown").not.toBeNull();
}

/** Criterion 3: the three options' inline Markdown and maths render inside `scope`. */
function expectRenderedOptions(scope: Element) {
	expect(scope.querySelector(".katex"), "the fraction renders with KaTeX").not.toBeNull();
	expect(hasReadableMathml(scope)).toBe(true);
	expect([...scope.querySelectorAll("code")].map((code) => code.textContent), "inline code").toContain("code");
	expect([...scope.querySelectorAll("strong")].map((strong) => strong.textContent), "emphasis").toContain("bold");
	expect(scope.textContent).not.toContain(FRACTION);
	expect(scope.textContent).not.toContain("**bold**");
}

/** Options never contain block content: no paragraph, display box or code block. */
function expectInlineOnly(scope: Element) {
	expect(scope.querySelector("p, pre, .katex-display, [role='group']")).toBeNull();
}

describe("the question list (a collection's page)", () => {
	async function openCollection(prompt = MATHS_PROMPT) {
		const question = { ...storedQuestion, prompt };
		mockedAxios.get.mockImplementation(async (url: string) => {
			if (url === `/api/collections/${week3.id}`) {
				return { status: 200, data: { collection: week3 } };
			}
			if (url === `/api/collections/${week3.id}/questions`) {
				return { status: 200, data: { questions: [question] } };
			}
			throw httpError(404, { error: "Not found." }, url);
		});
		wrapper = await mountRoute(`/collections/${week3.id}`);
		await waitFor(() => expect(document.querySelector("#questions-list li")).not.toBeNull());
		return document.querySelector<HTMLElement>("#questions-list li")!;
	}

	test("a prompt's inline and display maths and its Python block render", async () => {
		const item = await openCollection();

		await waitFor(() => expectRenderedPrompt(item));
	});

	test("an option's maths, code and emphasis render inline in the summary", async () => {
		const item = await openCollection();
		const options = item.querySelector("ul")!;

		await waitFor(() => expectRenderedOptions(options));
		expectInlineOnly(options);
	});

	test("raw HTML in a prompt shows as text", async () => {
		const item = await openCollection(HTML_PROMPT);

		await waitFor(() => expectLiteralHtml(item));
	});
});

describe("the question summary (McqSummary)", () => {
	test("renders option text as inline Markdown with maths, and still says which is correct", async () => {
		wrapper = mount(McqSummary, {
			props: { question: storedQuestion, idPrefix: "summary" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});

		await waitFor(() => expectRenderedOptions(wrapper!.element));
		expectInlineOnly(wrapper.element.querySelector("ul")!);
		const correct = [...wrapper.element.querySelectorAll("li")].filter((item) => /Correct/.test(item.textContent ?? ""));
		expect(correct).toHaveLength(1);
		expect(correct[0].querySelector(".katex"), "the correct option is the fraction").not.toBeNull();
	});
});

describe("the session page", () => {
	async function openSession(prompt = MATHS_PROMPT) {
		const question = { ...storedQuestion, prompt };
		mockedAxios.get.mockImplementation(async (url: string) => {
			if (url === `/api/sessions/${SESSION_ID}`) {
				return {
					status: 200,
					data: {
						session: {
							id: SESSION_ID,
							collectionId: week3.id,
							collectionTitle: week3.title,
							joinCode: "K7PX3M",
							status: "live",
							currentQuestionId: null,
							questionPhase: null,
							answerRevealed: false,
							resultsShown: false,
							startedAt: "2026-11-17T10:00:00.000Z",
							endedAt: null,
							updatedAt: "2026-11-17T10:00:00.000Z",
							qa: { enabled: false, perMinute: 5 },
						},
					},
				};
			}
			if (url === `/api/collections/${week3.id}/questions`) {
				return { status: 200, data: { questions: [question] } };
			}
			throw httpError(404, { error: "Not found." }, url);
		});
		wrapper = await mountRoute(`/sessions/${SESSION_ID}`);
		await waitFor(() => expect(document.querySelector("#session-questions-list li")).not.toBeNull());
		return document.querySelector<HTMLElement>("#session-questions-list li")!;
	}

	test("a question's prompt renders its maths and Python block", async () => {
		const item = await openSession();

		await waitFor(() => expectRenderedPrompt(item));
	});

	test("raw HTML in a prompt shows as text", async () => {
		const item = await openSession(HTML_PROMPT);

		await waitFor(() => expectLiteralHtml(item));
	});
});

describe("the results (QuestionResults and McqResults)", () => {
	const results: Results = {
		sessionId: SESSION_ID,
		questionId: storedQuestion.id,
		version: 1,
		responseCount: 4,
		type: "io.github.m-messer.engageed.mcq",
		options: [
			{ optionId: uuid(2011), count: 3 },
			{ optionId: uuid(2012), count: 1 },
			{ optionId: uuid(2013), count: 0 },
		],
	};

	function mountResults(prompt = MATHS_PROMPT) {
		wrapper = mount(QuestionResults, {
			props: { question: { ...storedQuestion, prompt }, number: 1, open: true, results, loading: false, error: "" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
		return wrapper;
	}

	test("the prompt above the results renders its maths and Python block", async () => {
		mountResults();
		const section = document.getElementById("question-results")!;

		await waitFor(() => expectRenderedPrompt(section));
	});

	test("raw HTML in the prompt shows as text", async () => {
		mountResults(HTML_PROMPT);

		await waitFor(() => expectLiteralHtml(document.getElementById("question-results")!));
	});

	test("each bar's option text renders inline, and the bar's name still includes it, maths and all", async () => {
		wrapper = mount(McqResults, {
			props: { question: storedQuestion, results, idPrefix: "r" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
		const list = wrapper.element as HTMLElement;

		await waitFor(() => expectRenderedOptions(list));
		expectInlineOnly(list);
		const bars = [...list.querySelectorAll<HTMLElement>("[role='progressbar']")];
		expect(bars).toHaveLength(3);
		const names = bars.map((bar) => (bar.getAttribute("aria-labelledby") ?? "").split(/\s+/).map((id) => document.getElementById(id)));
		expect(names.every((labels) => labels.length > 0 && labels.every((label) => label !== null))).toBe(true);
		expect(hasReadableMathml(names[0][0]!), "the fraction's bar is named by its MathML").toBe(true);
		expect(spokenText(names[1][0]!).trim()).toBe("code");
		expect(spokenText(names[2][0]!).trim()).toBe("bold choice");
		expect(list.textContent).toContain("3 (75%)");
	});
});

describe("the student's question (StudentQuestion)", () => {
	async function mountStudentQuestion(question: Question = studentQuestion(), options: { focusPrompt?: boolean, name?: string } = {}) {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { question, phase: "open", answer: null, feedback: null } });
		wrapper = mount(StudentQuestion, {
			props: { openQuestionId: question.id, title: "Week 3 quiz", name: options.name ?? "Sam", focusPrompt: options.focusPrompt ?? false },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
		await waitFor(() => expect(document.querySelector("input[type=radio], input[type=checkbox]")).not.toBeNull());
		return wrapper;
	}

	const promptOf = (question: Question) => document.getElementById(`student-question-${question.id}-prompt`);

	test("keeps a short \"Question\" h1 as the page heading, after who the student is in as", async () => {
		await mountStudentQuestion();

		const headings = document.querySelectorAll("h1");
		expect(headings).toHaveLength(1);
		expect(headings[0].textContent?.trim()).toBe("Question");
		const identity = [...document.querySelectorAll("p")].find((p) => /You[’']re in as Sam/.test(p.textContent ?? ""))!;
		expect(identity.compareDocumentPosition(headings[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	test("renders the prompt below the h1, in an element that keeps its id and tabindex -1, with maths and a code box", async () => {
		const question = studentQuestion();
		await mountStudentQuestion(question);

		await waitFor(() => expect(promptOf(question)?.querySelector(".katex")).not.toBeNull());
		const prompt = promptOf(question)!;
		expect(prompt.tagName, "the prompt is no longer the heading").not.toBe("H1");
		expect(prompt.closest("h1, h2, h3, h4, h5, h6"), "nor inside one").toBeNull();
		expect(prompt.getAttribute("tabindex")).toBe("-1");
		expect(document.querySelector("h1")!.compareDocumentPosition(prompt) & Node.DOCUMENT_POSITION_FOLLOWING, "the prompt follows the h1").toBeTruthy();
		expectRenderedPrompt(prompt);
	});

	test("raw HTML in the prompt shows as text", async () => {
		const question = studentQuestion(HTML_PROMPT);
		await mountStudentQuestion(question);

		await waitFor(() => expect(promptOf(question)?.querySelector(".katex")).not.toBeNull());
		expectLiteralHtml(promptOf(question)!);
	});

	test("with focusPrompt, the rendered prompt takes focus once the question has loaded", async () => {
		const question = studentQuestion();
		await mountStudentQuestion(question, { focusPrompt: true });

		await waitFor(() => expect(promptOf(question)?.querySelector(".katex")).not.toBeNull());
		await waitFor(() => expect(document.activeElement).toBe(promptOf(question)));
	});

	test("with focus nowhere, the next question's rendered prompt takes focus", async () => {
		const first = studentQuestion();
		await mountStudentQuestion(first);
		const next = studentQuestion("Next: is $\\frac{1}{2} = 0.5$?", false, uuid(2));
		mockedAxios.get.mockResolvedValue({ status: 200, data: { question: next, phase: "open", answer: null, feedback: null } });
		(document.activeElement as HTMLElement | null)?.blur();

		await wrapper!.setProps({ openQuestionId: next.id });

		await waitFor(() => expect(promptOf(next)?.querySelector(".katex")).not.toBeNull());
		await waitFor(() => expect(document.activeElement).toBe(promptOf(next)));
		expect(promptOf(next)!.tagName).not.toBe("H1");
	});

	test("the radio group stays labelled by the rendered prompt", async () => {
		const question = studentQuestion();
		await mountStudentQuestion(question);

		await waitFor(() => expect(promptOf(question)?.querySelector(".katex")).not.toBeNull());
		const group = document.querySelector("[role='radiogroup']")!;
		expect(group.getAttribute("aria-labelledby")?.split(/\s+/)).toContain(`student-question-${question.id}-prompt`);
		expect(spokenText(promptOf(question)!)).toContain("which of these is a value of");
		expect(hasReadableMathml(promptOf(question)!)).toBe(true);
	});

	test("the checkbox fieldset stays labelled by the rendered prompt and \"Select all that apply\"", async () => {
		const question = studentQuestion(MATHS_PROMPT, true);
		await mountStudentQuestion(question);

		await waitFor(() => expect(promptOf(question)?.querySelector(".katex")).not.toBeNull());
		const labelledBy = document.querySelector("fieldset")!.getAttribute("aria-labelledby")!.split(/\s+/);
		expect(labelledBy[0]).toBe(`student-question-${question.id}-prompt`);
		expect(document.getElementById(labelledBy[1])?.textContent).toBe("Select all that apply");
	});

	test("the options render inline maths and code in their labels", async () => {
		await mountStudentQuestion();

		await waitFor(() => expect(document.querySelector("label .katex")).not.toBeNull());
		const labels = [...document.querySelectorAll<HTMLInputElement>("input[type=radio]")].map((input) => input.labels?.[0]);
		expect(labels.every((label) => label !== undefined)).toBe(true);
		expect(hasReadableMathml(labels[0]!)).toBe(true);
		expect(labels[1]!.querySelector("code")?.textContent).toBe("code");
	});

	// Criterion 7, and ADR-005's rule for students' own text: these already hold and must keep holding.
	test("the student's display name shows literally, never as Markdown, HTML or maths", async () => {
		await mountStudentQuestion(studentQuestion(), { name: LITERAL_NAME });

		const identity = [...document.querySelectorAll("p")].find((p) => /You[’']re in as/.test(p.textContent ?? ""))!;
		expect(identity.textContent).toContain(`in as ${LITERAL_NAME}`);
		expect(identity.querySelector("b, strong, .katex")).toBeNull();
	});
});

describe("the student's options (McqAnswer)", () => {
	function mountAnswer(allowMultiple: boolean) {
		const question = studentQuestion(MATHS_PROMPT, allowMultiple);
		wrapper = mount(McqAnswer, {
			props: { question, idPrefix: "q", modelValue: { type: "io.github.m-messer.engageed.mcq", optionIds: [] } },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
		return wrapper;
	}

	const inputs = (kind: "radio" | "checkbox") => [...document.querySelectorAll<HTMLInputElement>(`input[type=${kind}]`)];
	const emitted = () => wrapper!.emitted("update:modelValue")?.map(([value]) => value);

	for (const kind of ["radio", "checkbox"] as const) {
		describe(kind === "radio" ? "single choice" : "select all that apply", () => {
			test(`each ${kind}'s label renders the option's inline Markdown and maths, with no block content`, async () => {
				mountAnswer(kind === "checkbox");

				await waitFor(() => expect(document.querySelector("label .katex")).not.toBeNull());
				const labels = inputs(kind).map((input) => input.labels?.[0]);
				expect(labels).toHaveLength(3);
				expect(labels.every((label) => label !== undefined)).toBe(true);
				for (const label of labels) {
					expectInlineOnly(label!);
				}
				expect(labels[0]!.querySelector(".katex")).not.toBeNull();
				expect(labels[1]!.querySelector("code")?.textContent).toBe("code");
				expect(labels[2]!.querySelector("strong")?.textContent).toBe("bold");
			});

			test(`each ${kind}'s accessible name includes its option's text, the maths' MathML included`, async () => {
				mountAnswer(kind === "checkbox");

				await waitFor(() => expect(document.querySelector("label .katex")).not.toBeNull());
				const labels = inputs(kind).map((input) => input.labels![0]);
				expect(hasReadableMathml(labels[0]), "the fraction's name comes from MathML").toBe(true);
				expect(spokenText(labels[0]).replace(/\s+/g, "")).toMatch(/1.*2/);
				expect(spokenText(labels[0])).not.toContain("$");
				expect(spokenText(labels[1]).trim()).toBe("code");
				expect(spokenText(labels[2]).trim()).toBe("bold choice");
			});

			test(`each ${kind} stays a native, focusable control, and activating its rendered label chooses it`, async () => {
				mountAnswer(kind === "checkbox");

				await waitFor(() => expect(document.querySelector("label .katex")).not.toBeNull());
				const controls = inputs(kind);
				expect(controls.every((control) => control.tabIndex >= 0 && !control.disabled)).toBe(true);
				if (kind === "radio") {
					expect(new Set(controls.map((control) => control.name)).size, "one group, so arrow keys move between them").toBe(1);
				}
				controls[0].focus();
				expect(document.activeElement).toBe(controls[0]);
				controls[0].labels![0].querySelector<HTMLElement>(".katex")!.click();
				await settle();

				expect(emitted()).toEqual([{ type: "io.github.m-messer.engageed.mcq", optionIds: [uuid(11)] }]);
			});
		});
	}
});

// Criterion 7: a display name is never rendered. The waiting view already shows it literally and must keep doing so.
describe("display names", () => {
	test("the student's waiting view shows a name of HTML, Markdown and maths literally", async () => {
		wrapper = mount(StudentWaiting, {
			props: { title: "Week 3 quiz", name: LITERAL_NAME, ended: false },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
		await settle();

		const heading = document.querySelector("h1")!;
		expect(heading.textContent).toContain(LITERAL_NAME);
		expect(heading.querySelector("b, strong, .katex")).toBeNull();
	});
});
