import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mcqQuestion, type McqFixture, uuid, week2, week3 } from "../../questionFixtures";
import { httpError, instructor, networkError } from "../../utils";

// Acceptance tests for F5 "MCQ authoring" (web), written from the acceptance
// criteria. Each test boots the whole app (App.vue, the real router with its
// guard, the real pages, the question-type registry and editors) on fresh
// modules, with only axios mocked, and finds controls the way assistive
// technology would: by role, accessible name and label.

global.ResizeObserver = require("resize-observer-polyfill");
// jsdom has no visualViewport; Vuetify's overlays (the dialogs) need one.
Object.defineProperty(window, "visualViewport", {
	value: {
		width: 360,
		height: 740,
		scale: 1,
		offsetLeft: 0,
		offsetTop: 0,
		pageTop: 0,
		pageLeft: 0,
		addEventListener: () => undefined,
		removeEventListener: () => undefined,
	},
	writable: true,
	configurable: true,
});

type Mocked = ReturnType<typeof vi.fn>;
type Axios = { get: Mocked, post: Mocked, put: Mocked, patch: Mocked, delete: Mocked };

const COLLECTION = `/api/collections/${week3.id}`;
const QUESTIONS = `${COLLECTION}/questions`;
const ORDER = `${QUESTIONS}/order`;
const questionUrl = (id: string) => `${QUESTIONS}/${id}`;
const listPath = `/collections/${week3.id}`;
const newPath = `${listPath}/questions/new?type=io.github.m-messer.engageed.mcq`;
const editPath = (id: string) => `${listPath}/questions/${id}`;

// The API's 409 messages (apps/api/src/routes/questions.ts). The has-responses ones are gone (ADR-010).
const OPEN_NO_EDIT = "This question is open in a session and can no longer be changed.";
const OPEN_NO_DELETE = "This question is open in a session and cannot be deleted.";
const QUESTIONS_CHANGED = "The questions have changed. Reload and try again.";
const LIMIT_REACHED = "A collection can have at most 200 questions.";

const q1 = mcqQuestion(1, { prompt: "What is 2 + 2?" });
const q2 = mcqQuestion(2, { prompt: "Which are prime?" });
const q3 = mcqQuestion(3, { prompt: "Pick a colour" });

let wrapper: VueWrapper | undefined;

type Server = {
	signedIn: boolean
	questions: McqFixture[]
	questionsReply?: () => Promise<unknown>
};

function serve(axios: Axios, server: Server) {
	axios.get.mockImplementation(async (url: string) => {
		if (url === "/api/auth/me") {
			if (!server.signedIn) {
				throw httpError(401, { error: "You are not signed in." }, url);
			}
			return { status: 200, data: { user: instructor } };
		}
		if (url === "/api/collections") {
			return { status: 200, data: { collections: [week3, week2], hasMore: false } };
		}
		if (url === QUESTIONS) {
			if (server.questionsReply) {
				return server.questionsReply();
			}
			return { status: 200, data: { questions: server.questions } };
		}
		const one = /^\/api\/collections\/[^/]+\/questions\/([^/]+)$/.exec(url);
		if (one) {
			const found = server.questions.find((q) => q.id === decodeURIComponent(one[1]));
			if (!found) {
				throw httpError(404, { error: "Question not found." }, url);
			}
			return { status: 200, data: { question: found } };
		}
		if (url === COLLECTION) {
			return { status: 200, data: { collection: week3 } };
		}
		throw httpError(404, { error: "Collection not found." }, url);
	});
}

async function boot(path: string, server: Partial<Server> = {}) {
	vi.resetModules();
	const axios = (await import("axios")).default as unknown as Axios;
	const state: Server = { signedIn: true, questions: [q1, q2, q3], ...server };
	serve(axios, state);
	const { createVuetify } = await import("vuetify");
	const components = await import("vuetify/components");
	const directives = await import("vuetify/directives");
	const router = (await import("../../../src/router")).default;
	const App = (await import("../../../src/App.vue")).default;

	await router.push(path);
	wrapper = mount(App, {
		global: { plugins: [createVuetify({ components, directives }), router] },
		attachTo: document.body,
	});
	await router.isReady();
	await settle();
	return { axios, router, state };
}

async function settle() {
	for (let i = 0; i < 8; i++) {
		await flushPromises();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

// Accessibility-tree style queries.

function accessibleName(el: Element): string {
	const labelledBy = el.getAttribute("aria-labelledby");
	if (labelledBy) {
		const text = labelledBy
			.split(/\s+/)
			.map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
			.join(" ")
			.trim();
		if (text) {
			return text;
		}
	}
	const ariaLabel = el.getAttribute("aria-label")?.trim();
	if (ariaLabel) {
		return ariaLabel;
	}
	if (el.id) {
		const label = [...document.querySelectorAll("label")]
			.filter((l) => l.htmlFor === el.id)
			.map((l) => l.textContent?.trim() ?? "")
			.find(Boolean);
		if (label) {
			return label;
		}
	}
	const wrapping = el.closest("label")?.textContent?.trim();
	if (wrapping) {
		return wrapping;
	}
	if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
		return "";
	}
	return el.textContent?.replace(/\s+/g, " ").trim() ?? "";
}

/** The text of what aria-describedby points to. */
function description(el: Element): string {
	return (el.getAttribute("aria-describedby") ?? "")
		.split(/\s+/)
		.filter(Boolean)
		.map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
		.join(" ");
}

function isHidden(el: Element): boolean {
	for (let node: Element | null = el; node; node = node.parentElement) {
		if (node.getAttribute("aria-hidden") === "true") {
			return true;
		}
		if (node instanceof HTMLElement && (node.style.display === "none" || node.hidden)) {
			return true;
		}
		if (node.classList.contains("v-overlay") && !node.classList.contains("v-overlay--active")) {
			return true;
		}
	}
	return false;
}

function controls(scope: ParentNode = document): HTMLElement[] {
	return [...scope.querySelectorAll<HTMLElement>("button, a[href], [role=button], [role=link]")].filter((el) => !isHidden(el));
}

function fields(scope: ParentNode = document): HTMLElement[] {
	return [...scope.querySelectorAll<HTMLElement>("input:not([type=hidden]), textarea, select")].filter(
		(el) => !isHidden(el) && !el.classList.contains("v-textarea__sizer") && el.tabIndex >= 0,
	);
}

function control(name: RegExp | string, scope: ParentNode = document): HTMLElement {
	const matches = controls(scope).filter((el) => {
		const n = accessibleName(el);
		return typeof name === "string" ? n === name : name.test(n);
	});
	if (matches.length === 0) {
		throw new Error(`no control named ${name}; have: ${controls(scope).map((el) => JSON.stringify(accessibleName(el))).join(", ")}`);
	}
	return matches[0];
}

function queryControl(name: RegExp, scope: ParentNode = document): HTMLElement | undefined {
	return controls(scope).find((el) => name.test(accessibleName(el)));
}

function field(name: RegExp | string, scope: ParentNode = document): HTMLInputElement | HTMLTextAreaElement {
	const matches = fields(scope).filter((el) => {
		const n = accessibleName(el);
		return typeof name === "string" ? n === name : name.test(n);
	});
	if (matches.length === 0) {
		throw new Error(`no field named ${name}; have: ${fields(scope).map((el) => JSON.stringify(accessibleName(el))).join(", ")}`);
	}
	return matches[0] as HTMLInputElement | HTMLTextAreaElement;
}

async function press(name: RegExp | string, scope: ParentNode = document) {
	control(name, scope).click();
	await settle();
}

async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
	el.value = value;
	el.dispatchEvent(new Event("input", { bubbles: true }));
	await settle();
}

function openDialogs(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("[role=dialog], [role=alertdialog]")].filter((el) => !isHidden(el));
}

function theDialog(): HTMLElement {
	const open = openDialogs();
	expect(open, "exactly one open dialog").toHaveLength(1);
	return open[0];
}

function inLiveRegion(el: Element | null, roles: string[]): boolean {
	for (let node = el; node; node = node.parentElement) {
		const role = node.getAttribute("role");
		const live = node.getAttribute("aria-live");
		if ((role && roles.includes(role)) || (live && live !== "off" && roles.includes(live === "assertive" ? "alert" : "status"))) {
			return true;
		}
	}
	return false;
}

function innermost(text: string | RegExp): Element | null {
	const has = (el: Element) => (typeof text === "string" ? el.textContent?.includes(text) : text.test(el.textContent ?? "")) ?? false;
	const all = [...document.body.querySelectorAll("*")].filter((el) => has(el) && !isHidden(el));
	return all.find((el) => ![...el.children].some(has)) ?? null;
}

function expectAlert(message: string) {
	const shown = innermost(message);
	expect(shown, `"${message}" is shown`).not.toBeNull();
	expect(inLiveRegion(shown, ["alert"]), `"${message}" is in an alert`).toBe(true);
}

/** The list element holding the questions: the one whose items have "Question n" headings. */
function questionItems(): HTMLLIElement[] {
	const lists = [...document.querySelectorAll<HTMLElement>("ol, ul")].filter(
		(list) => !isHidden(list) && [...list.children].some((li) => /^Question \d+$/.test(li.querySelector("h2, h3, h4")?.textContent?.trim() ?? "")),
	);
	if (lists.length === 0) {
		return [];
	}
	return [...lists[0].children] as HTMLLIElement[];
}

function shownPrompts(): string[] {
	return questionItems().map((li) => {
		const prompts = [q1, q2, q3, ...extra].map((q) => q.prompt).filter((p) => li.textContent?.includes(p));
		return prompts[0] ?? "";
	});
}
let extra: McqFixture[] = [];

function itemFor(prompt: string): HTMLLIElement {
	const item = questionItems().find((li) => li.textContent?.includes(prompt));
	if (!item) {
		throw new Error(`no question "${prompt}" in ${JSON.stringify(shownPrompts())}`);
	}
	return item;
}

async function editorReady() {
	await vi.waitFor(() => expect(fields().some((el) => /question/i.test(accessibleName(el)))).toBe(true), { timeout: 5000 });
	await vi.waitFor(() => expect(fields().some((el) => /option 1/i.test(accessibleName(el)))).toBe(true), { timeout: 5000 });
	await settle();
}

function optionTexts(): (HTMLInputElement | HTMLTextAreaElement)[] {
	return fields().filter((el) => /^Option \d+$/.test(accessibleName(el))) as (HTMLInputElement | HTMLTextAreaElement)[];
}

/** Checkboxes of the editor that are not an option's: the allowMultiple switch and the shell's reveal-on-close box. */
const NOT_OPTION_CHECKBOXES = ["Students can choose more than one option", "Reveal the answer when this question closes"];

/** The options' "is correct" checkboxes: every checkbox but those above. */
function correctBoxes(): HTMLInputElement[] {
	return fields().filter(
		(el) => el instanceof HTMLInputElement && el.type === "checkbox" && !NOT_OPTION_CHECKBOXES.includes(accessibleName(el)),
	) as HTMLInputElement[];
}

async function submit() {
	const button = document.querySelector<HTMLButtonElement>("form button[type=submit]");
	expect(button, "the editor has a submit button").not.toBeNull();
	button!.click();
	await settle();
}

beforeEach(() => {
	document.body.innerHTML = "";
	extra = [];
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("AC11: the collection page lists its questions", () => {
	test("in the server's order, as items of a list, each numbered with its prompt and options", async () => {
		await boot(listPath);
		expect(shownPrompts()).toEqual(["What is 2 + 2?", "Which are prime?", "Pick a colour"]);
		expect(questionItems().map((li) => li.querySelector("h2, h3, h4")?.textContent?.trim())).toEqual(["Question 1", "Question 2", "Question 3"]);
		expect(itemFor("Which are prime?").textContent).toContain("Right 2");
		expect(itemFor("Which are prime?").textContent).toContain("Wrong 2");
	});

	test("which options are correct is said in text, not by colour alone", async () => {
		const mixed = mcqQuestion(1, {
			prompt: "Mixed",
			content: {
				options: [
					{ id: uuid(9001), text: "Alpha", correct: true },
					{ id: uuid(9002), text: "Beta", correct: false },
					{ id: uuid(9003), text: "Gamma", correct: true },
				],
			},
		});
		extra = [mixed];
		await boot(listPath, { questions: [mixed] });
		const item = itemFor("Mixed");
		const optionLis = [...item.querySelectorAll("li")];
		const textOf = (t: string) => optionLis.find((li) => li.textContent?.includes(t))?.textContent?.replace(/\s+/g, " ") ?? "";
		expect(textOf("Alpha")).toMatch(/correct/i);
		expect(textOf("Gamma")).toMatch(/correct/i);
		expect(textOf("Beta")).not.toMatch(/correct/i);
	});

	test("a poll (no option correct) is shown without any option marked correct", async () => {
		const poll = mcqQuestion(1, { prompt: "Poll", content: { options: [{ id: uuid(9101), text: "Yes", correct: false }, { id: uuid(9102), text: "No", correct: false }] } });
		extra = [poll];
		await boot(listPath, { questions: [poll] });
		for (const li of itemFor("Poll").querySelectorAll("li")) {
			expect(li.textContent).not.toMatch(/^\s*correct/i);
		}
	});

	test("says so when there are none, and offers to add one", async () => {
		await boot(listPath, { questions: [] });
		expect(document.body.textContent).toMatch(/no questions/i);
		expect(questionItems()).toHaveLength(0);
		expect(queryControl(/add a question/i)).toBeDefined();
	});

	test("shows the server's error with a retry, and retrying shows the list", async () => {
		let fail = true;
		const { axios } = await boot(listPath, {
			questionsReply: async () => {
				if (fail) {
					throw httpError(500, { error: "Something went wrong on our side." }, QUESTIONS);
				}
				return { status: 200, data: { questions: [q1, q2, q3] } };
			},
		});
		expectAlert("Something went wrong on our side.");
		expect(document.body.textContent).not.toMatch(/no questions/i);
		const retry = control(/try again|retry/i);
		expect(retry.tagName).toBe("BUTTON");

		fail = false;
		retry.click();
		await settle();
		expect(axios.get.mock.calls.filter(([u]) => u === QUESTIONS)).toHaveLength(2);
		expect(shownPrompts()).toEqual(["What is 2 + 2?", "Which are prime?", "Pick a colour"]);
		expect(innermost("Something went wrong on our side.")).toBeNull();
	});

	test("a network failure, or a body that is not the contract's shape, is an error with a retry, not an empty list", async () => {
		await boot(listPath, { questionsReply: async () => { throw networkError(QUESTIONS); } });
		expect(document.querySelector("[role=alert]")?.textContent?.trim()).toBeTruthy();
		expect(queryControl(/try again|retry/i)).toBeDefined();
		wrapper?.unmount();
		document.body.innerHTML = "";
		await boot(listPath, { questionsReply: async () => ({ status: 200, data: { questions: [{ id: 1 }] } }) });
		expect(document.body.textContent).not.toMatch(/no questions/i);
		expect(queryControl(/try again|retry/i)).toBeDefined();
	});
});

describe("AC11: adding a multiple-choice question", () => {
	test("from the list: prompt, add and remove options, mark correct; POSTs the contract's body and returns to the list", async () => {
		const { axios, router, state } = await boot(listPath);
		// With more than one question type, Add a question opens a menu of them.
		await press(/add a question/i);
		await press(/^multiple choice$/i);
		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(`${listPath}/questions/new`), { timeout: 5000 });
		await editorReady();

		expect(optionTexts()).toHaveLength(2);
		expect(correctBoxes().every((box) => !box.checked)).toBe(true);
		await type(field(/^question$/i), "  Which are mammals?  ");
		await press(/add option/i);
		await press(/add option/i);
		expect(optionTexts()).toHaveLength(4);
		const [o1, o2, o3, o4] = optionTexts();
		await type(o1, "Whale");
		await type(o2, "Shark");
		await type(o3, "Bat");
		await type(o4, "Trout");
		await press("Remove option 4");
		expect(optionTexts()).toHaveLength(3);
		correctBoxes()[0].click();
		correctBoxes()[2].click();
		await settle();
		expect(correctBoxes().map((b) => b.checked)).toEqual([true, false, true]);

		const created = mcqQuestion(4, {
			prompt: "Which are mammals?",
			content: {
				options: [
					{ id: uuid(5001), text: "Whale", correct: true },
					{ id: uuid(5002), text: "Shark", correct: false },
					{ id: uuid(5003), text: "Bat", correct: true },
				],
			},
		});
		axios.post.mockImplementationOnce(async () => {
			state.questions = [q1, q2, q3, created];
			return { status: 201, data: { question: created } };
		});
		extra = [created];
		await submit();

		expect(axios.post).toHaveBeenCalledTimes(1);
		const [url, body, config] = axios.post.mock.calls[0];
		expect(url).toBe(QUESTIONS);
		expect(body).toEqual({
			type: "io.github.m-messer.engageed.mcq",
			prompt: "Which are mammals?",
			explanation: "",
			revealOnClose: false,
			content: {
				allowMultiple: false,
				options: [
					{ text: "Whale", correct: true },
					{ text: "Shark", correct: false },
					{ text: "Bat", correct: true },
				],
			},
		});
		expect(config?.headers?.["Content-Type"]).toBe("application/json");
		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(listPath), { timeout: 5000 });
		await settle();
		expect(shownPrompts()).toEqual(["What is 2 + 2?", "Which are prime?", "Pick a colour", "Which are mammals?"]);
	});

	test("with no option correct (a poll) and from the empty state", async () => {
		const { axios, router } = await boot(listPath, { questions: [] });
		await press(/add a question/i);
		await press(/^multiple choice$/i);
		await editorReady();
		await type(field(/^question$/i), "Coffee or tea?");
		await type(optionTexts()[0], "Coffee");
		await type(optionTexts()[1], "Tea");
		axios.post.mockResolvedValueOnce({ status: 201, data: { question: mcqQuestion(1, { prompt: "Coffee or tea?" }) } });
		await submit();
		expect(axios.post.mock.calls[0][1].content.options).toEqual([
			{ text: "Coffee", correct: false },
			{ text: "Tea", correct: false },
		]);
		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(listPath), { timeout: 5000 });
	});

	test("options are limited to 2–10: Remove is unavailable at 2, Add option at 10", async () => {
		await boot(newPath);
		await editorReady();
		for (const remove of controls().filter((el) => /remove option/i.test(accessibleName(el)))) {
			expect((remove as HTMLButtonElement).disabled).toBe(true);
		}
		for (let i = 0; i < 8; i++) {
			await press(/add option/i);
		}
		expect(optionTexts()).toHaveLength(10);
		expect((control(/add option/i) as HTMLButtonElement).disabled).toBe(true);
		expect(controls().filter((el) => /remove option/i.test(accessibleName(el))).every((b) => !(b as HTMLButtonElement).disabled)).toBe(true);
	});

	test("a full collection's 409 is shown, and the typed question stays", async () => {
		const { axios } = await boot(newPath);
		await editorReady();
		await type(field(/^question$/i), "One more");
		await type(optionTexts()[0], "A");
		await type(optionTexts()[1], "B");
		axios.post.mockRejectedValueOnce(httpError(409, { error: LIMIT_REACHED }, QUESTIONS));
		await submit();
		expectAlert(LIMIT_REACHED);
		expect(field(/^question$/i).value).toBe("One more");
	});
});

describe("AC10: the editor shows the shared validation messages beside the field before submitting", () => {
	test.each([
		["an empty question", "", "You must enter the question."],
		["a space-only question", "    ", "You must enter the question."],
		["a 2001-character question", "q".repeat(2001), "The question must be at most 2000 characters long."],
	])("%s", async (_label, value, message) => {
		const { axios } = await boot(newPath);
		await editorReady();
		await type(optionTexts()[0], "A");
		await type(optionTexts()[1], "B");
		const prompt = field(/^question$/i);
		await type(prompt, value);
		await submit();

		expect(axios.post).not.toHaveBeenCalled();
		const container = prompt.closest(".v-input") ?? prompt.parentElement!;
		expect(container.textContent).toContain(message);
		expect(description(prompt)).toContain(message);
	});

	test.each([
		["an empty option", "", "You must enter the option's text."],
		["a 501-character option", "o".repeat(501), "An option must be at most 500 characters long."],
	])("%s", async (_label, value, message) => {
		const { axios } = await boot(newPath);
		await editorReady();
		await type(field(/^question$/i), "Valid?");
		await type(optionTexts()[0], "Fine");
		const second = optionTexts()[1];
		await type(second, value);
		await submit();

		expect(axios.post).not.toHaveBeenCalled();
		const container = second.closest(".v-input") ?? second.parentElement!;
		expect(container.textContent).toContain(message);
		expect(description(second)).toContain(message);
		const first = optionTexts()[0];
		expect((first.closest(".v-input") ?? first.parentElement!).textContent).not.toContain(message);
	});

	test("accepts the boundaries: a 2000-character question and a 500-character option", async () => {
		const { axios } = await boot(newPath);
		await editorReady();
		await type(field(/^question$/i), "q".repeat(2000));
		await type(optionTexts()[0], "o".repeat(500));
		await type(optionTexts()[1], "b");
		axios.post.mockResolvedValueOnce({ status: 201, data: { question: mcqQuestion(4) } });
		await submit();
		expect(axios.post).toHaveBeenCalledTimes(1);
		expect(axios.post.mock.calls[0][1].prompt).toHaveLength(2000);
	});

	test("a 400 from the server is shown with its message", async () => {
		const { axios } = await boot(newPath);
		await editorReady();
		await type(field(/^question$/i), "Q");
		await type(optionTexts()[0], "A");
		await type(optionTexts()[1], "B");
		axios.post.mockRejectedValueOnce(httpError(400, { error: "A multiple-choice question needs at least 2 options." }, QUESTIONS));
		await submit();
		expectAlert("A multiple-choice question needs at least 2 options.");
	});
});

describe("AC11: editing a question", () => {
	test("loads it into the form; PUTs the whole question, kept options with their ids and new ones without", async () => {
		const { axios, router } = await boot(editPath(q2.id));
		await editorReady();
		expect(field(/^question$/i).value).toBe("Which are prime?");
		expect(optionTexts().map((el) => el.value)).toEqual(["Right 2", "Wrong 2"]);
		expect(correctBoxes().map((b) => b.checked)).toEqual([true, false]);

		await type(field(/^question$/i), "Which are prime numbers?");
		await press(/add option/i);
		await type(optionTexts()[2], "Seven");
		correctBoxes()[2].click();
		await settle();
		await press("Remove option 1");
		expect(optionTexts().map((el) => el.value)).toEqual(["Wrong 2", "Seven"]);

		const saved = { ...q2, prompt: "Which are prime numbers?" };
		axios.put.mockResolvedValueOnce({ status: 200, data: { question: saved } });
		await submit();

		expect(axios.put).toHaveBeenCalledTimes(1);
		const [url, body, config] = axios.put.mock.calls[0];
		expect(url).toBe(questionUrl(q2.id));
		expect(body).toEqual({
			type: "io.github.m-messer.engageed.mcq",
			prompt: "Which are prime numbers?",
			explanation: "",
			revealOnClose: false,
			content: { allowMultiple: false, options: [{ id: q2.content.options[1].id, text: "Wrong 2", correct: false }, { text: "Seven", correct: true }] },
		});
		expect(config?.headers?.["Content-Type"]).toBe("application/json");
		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(listPath), { timeout: 5000 });
	});

	test("is reached from the list's Edit control", async () => {
		const { router } = await boot(listPath);
		await press("Edit question 2", itemFor("Which are prime?"));
		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(editPath(q2.id)), { timeout: 5000 });
		await editorReady();
		expect(field(/^question$/i).value).toBe("Which are prime?");
	});

	test.each([
		["open in a session", OPEN_NO_EDIT],
	])("a 409 (%s) is shown and the edits stay in the form", async (_label, message) => {
		const { axios, router } = await boot(editPath(q1.id));
		await editorReady();
		await type(field(/^question$/i), "Edited");
		axios.put.mockRejectedValueOnce(httpError(409, { error: message }, questionUrl(q1.id)));
		await submit();
		expectAlert(message);
		expect(field(/^question$/i).value).toBe("Edited");
		expect(router.currentRoute.value.path).toBe(editPath(q1.id));
	});

	test("a question on screen in a live session cannot be edited from the list, and says why in text", async () => {
		const inUse = { ...q1, inUse: true };
		await boot(listPath, { questions: [inUse, q2] });
		const item = itemFor(q1.prompt);
		const edit = control("Edit question 1", item) as HTMLButtonElement | HTMLAnchorElement;
		const del = control("Delete question 1", item) as HTMLButtonElement;
		const disabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true" || !el.hasAttribute("href") && el.tagName === "A";
		expect(disabled(edit)).toBe(true);
		expect(disabled(del)).toBe(true);
		expect(item.textContent).toMatch(/live session/i);
		expect((control("Move question 1 down", item) as HTMLButtonElement).disabled).toBe(false);
	});
});

describe("AC11: deleting a question after confirming", () => {
	test("asks first, naming the question; sends DELETE with a JSON body only after confirming; positions close up", async () => {
		const { axios } = await boot(listPath);
		axios.delete.mockResolvedValueOnce({ status: 204, data: "" });
		await press("Delete question 2", itemFor("Which are prime?"));
		const dialog = theDialog();
		expect(dialog.textContent).toContain("Which are prime?");
		expect(axios.delete).not.toHaveBeenCalled();

		await press(/^delete$/i, dialog);
		expect(axios.delete).toHaveBeenCalledTimes(1);
		const [url, config] = axios.delete.mock.calls[0];
		expect(url).toBe(questionUrl(q2.id));
		expect(config?.data).toEqual({});
		expect(config?.headers?.["Content-Type"]).toBe("application/json");
		expect(shownPrompts()).toEqual(["What is 2 + 2?", "Pick a colour"]);
		expect(questionItems().map((li) => li.querySelector("h2, h3, h4")?.textContent?.trim())).toEqual(["Question 1", "Question 2"]);
		const announced = [...document.querySelectorAll("[role=status], [aria-live=polite]")].find((el) => /deleted/i.test(el.textContent ?? ""));
		expect(announced, "the deletion is announced").toBeDefined();
	});

	test("cancel or Escape sends nothing and keeps the question", async () => {
		const { axios } = await boot(listPath);
		await press("Delete question 1", itemFor(q1.prompt));
		await press(/cancel/i, theDialog());
		expect(openDialogs()).toHaveLength(0);
		await press("Delete question 1", itemFor(q1.prompt));
		theDialog().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		await settle();
		expect(axios.delete).not.toHaveBeenCalled();
		expect(shownPrompts()).toEqual(["What is 2 + 2?", "Which are prime?", "Pick a colour"]);
	});

	test.each([
		["open in a session", OPEN_NO_DELETE],
	])("a 409 (%s) keeps the question and shows the message in an alert", async (_label, message) => {
		const { axios } = await boot(listPath);
		axios.delete.mockRejectedValueOnce(httpError(409, { error: message }, questionUrl(q1.id)));
		await press("Delete question 1", itemFor(q1.prompt));
		await press(/^delete$/i, theDialog());
		expect(axios.delete).toHaveBeenCalledTimes(1);
		expect(shownPrompts()).toEqual(["What is 2 + 2?", "Which are prime?", "Pick a colour"]);
		expectAlert(message);
	});
});

describe("AC11: moving a question up or down", () => {
	test("Move down sends every id in the new order and the list shows it", async () => {
		const { axios } = await boot(listPath);
		const reordered = [{ ...q2, position: 0 }, { ...q1, position: 1 }, q3];
		axios.put.mockResolvedValueOnce({ status: 200, data: { questions: reordered } });
		await press("Move question 1 down", itemFor(q1.prompt));

		expect(axios.put).toHaveBeenCalledTimes(1);
		const [url, body, config] = axios.put.mock.calls[0];
		expect(url).toBe(ORDER);
		expect(body).toEqual({ questionIds: [q2.id, q1.id, q3.id] });
		expect(config?.headers?.["Content-Type"]).toBe("application/json");
		expect(shownPrompts()).toEqual(["Which are prime?", "What is 2 + 2?", "Pick a colour"]);
	});

	test("Move up sends the new order", async () => {
		const { axios } = await boot(listPath);
		axios.put.mockResolvedValueOnce({ status: 200, data: { questions: [q1, { ...q3, position: 1 }, { ...q2, position: 2 }] } });
		await press("Move question 3 up", itemFor(q3.prompt));
		expect(axios.put.mock.calls[0][1]).toEqual({ questionIds: [q1.id, q3.id, q2.id] });
		expect(shownPrompts()).toEqual(["What is 2 + 2?", "Pick a colour", "Which are prime?"]);
	});

	test("the first cannot move up and the last cannot move down", async () => {
		await boot(listPath);
		expect((control("Move question 1 up") as HTMLButtonElement).disabled).toBe(true);
		expect((control("Move question 3 down") as HTMLButtonElement).disabled).toBe(true);
		expect((control("Move question 2 up") as HTMLButtonElement).disabled).toBe(false);
		expect((control("Move question 2 down") as HTMLButtonElement).disabled).toBe(false);
	});

	test("a 409 says the questions changed and shows the server's order", async () => {
		const { axios, state } = await boot(listPath);
		axios.put.mockImplementationOnce(async () => {
			state.questions = [q3, q1];
			throw httpError(409, { error: QUESTIONS_CHANGED }, ORDER);
		});
		await press("Move question 1 down", itemFor(q1.prompt));
		expectAlert(QUESTIONS_CHANGED);
		expect(shownPrompts()).toEqual(["Pick a colour", "What is 2 + 2?"]);
	});

	test("another failure puts the list back as it was and says so", async () => {
		const { axios } = await boot(listPath);
		axios.put.mockRejectedValueOnce(httpError(500, { error: "The server could not save it." }, ORDER));
		await press("Move question 2 up", itemFor(q2.prompt));
		expectAlert("The server could not save it.");
		expect(shownPrompts()).toEqual(["What is 2 + 2?", "Which are prime?", "Pick a colour"]);
	});
});

describe("AC11: accessibility", () => {
	function expectNamedAndReachable(scope: ParentNode = document) {
		for (const el of controls(scope)) {
			const html = el.outerHTML.slice(0, 160);
			expect(accessibleName(el), html).not.toBe("");
			expect(el.tagName === "BUTTON" || (el.tagName === "A" && el.hasAttribute("href")), html).toBe(true);
			if (!(el as HTMLButtonElement).disabled) {
				expect(el.tabIndex, html).toBeGreaterThanOrEqual(0);
			}
		}
		for (const el of fields(scope)) {
			expect(accessibleName(el), el.outerHTML.slice(0, 160)).not.toBe("");
			expect(el.tabIndex).toBeGreaterThanOrEqual(0);
		}
	}

	test("on the list, every control has a name, is a button or link and is in the tab order; per-question controls name their question", async () => {
		await boot(listPath);
		expectNamedAndReachable();
		for (const [n, q] of [[1, q1], [2, q2], [3, q3]] as const) {
			const item = itemFor(q.prompt);
			for (const name of [`Move question ${n} up`, `Move question ${n} down`, `Edit question ${n}`, `Delete question ${n}`]) {
				expect(queryControl(new RegExp(`^${name}$`), item), name).toBeDefined();
			}
		}
	});

	test("in the empty and failed states too", async () => {
		await boot(listPath, { questions: [] });
		expectNamedAndReachable();
		wrapper?.unmount();
		document.body.innerHTML = "";
		await boot(listPath, { questionsReply: async () => { throw httpError(500, { error: "Down." }, QUESTIONS); } });
		expectNamedAndReachable();
	});

	test("in the editor, every field and control is named and reachable, and the correct checkboxes say which option they mark", async () => {
		await boot(editPath(q1.id));
		await editorReady();
		expectNamedAndReachable();
		const boxes = correctBoxes();
		expect(boxes.map((b) => accessibleName(b))).toEqual(["Option 1 is correct", "Option 2 is correct"]);
		// The state is the checkbox's own checked state, which assistive technology reads out.
		expect(boxes.map((b) => b.checked)).toEqual([true, false]);
		expect(boxes.every((b) => b.type === "checkbox")).toBe(true);
		const removes = controls().filter((el) => /^Remove option \d+$/.test(accessibleName(el)));
		expect(removes.map((el) => accessibleName(el))).toEqual(["Remove option 1", "Remove option 2"]);
	});

	test("the delete confirmation is a labelled modal dialog with named buttons and focus inside", async () => {
		await boot(listPath);
		await press("Delete question 1", itemFor(q1.prompt));
		const dialog = theDialog();
		const name = dialog.getAttribute("aria-labelledby") ? accessibleName(dialog) : dialog.getAttribute("aria-label") ?? "";
		expect(name).not.toBe("");
		expect(dialog.getAttribute("aria-modal")).toBe("true");
		for (const button of controls(dialog)) {
			expect(accessibleName(button)).not.toBe("");
		}
		expect(dialog.contains(document.activeElement), "focus moves into the dialog").toBe(true);
	});

	test("exactly one h1 on the list and in the editor", async () => {
		const h1s = () => [...document.querySelectorAll("h1")].filter((el) => !isHidden(el));
		await boot(listPath);
		expect(h1s()).toHaveLength(1);
		wrapper?.unmount();
		document.body.innerHTML = "";
		await boot(newPath);
		await editorReady();
		expect(h1s()).toHaveLength(1);
	});
});

describe("F8 AC11: students can choose more than one option", () => {
	const ALLOW_MULTIPLE = "Students can choose more than one option";

	/** The editor's labelled switch for `allowMultiple`, found by its accessible name. */
	function allowMultipleSwitch(): HTMLInputElement {
		const found = fields().find((el) => accessibleName(el) === ALLOW_MULTIPLE);
		if (!found) {
			throw new Error(`no field named "${ALLOW_MULTIPLE}"; have: ${fields().map((el) => JSON.stringify(accessibleName(el))).join(", ")}`);
		}
		return found as HTMLInputElement;
	}

	async function fillNew(prompt: string) {
		await type(field(/^question$/i), prompt);
		await type(optionTexts()[0], "A");
		await type(optionTexts()[1], "B");
	}

	test("a new question has the switch, off, as a labelled control in the tab order", async () => {
		await boot(newPath);
		await editorReady();

		const toggle = allowMultipleSwitch();
		expect(toggle.type).toBe("checkbox");
		expect(toggle.checked).toBe(false);
		expect(toggle.disabled).toBe(false);
		expect(toggle.tabIndex).toBeGreaterThanOrEqual(0);
	});

	test("left off, the new question is sent with allowMultiple false", async () => {
		const { axios } = await boot(newPath);
		await editorReady();
		await fillNew("One answer");
		axios.post.mockResolvedValueOnce({ status: 201, data: { question: mcqQuestion(4, { prompt: "One answer" }) } });

		await submit();

		expect(axios.post).toHaveBeenCalledTimes(1);
		expect(axios.post.mock.calls[0][1].content.allowMultiple).toBe(false);
	});

	test("switched on, the new question is sent with allowMultiple true", async () => {
		const { axios } = await boot(newPath);
		await editorReady();
		await fillNew("Select all");
		allowMultipleSwitch().click();
		await settle();
		expect(allowMultipleSwitch().checked).toBe(true);
		const created = mcqQuestion(4, { prompt: "Select all", content: { allowMultiple: true, options: mcqQuestion(4).content.options } });
		axios.post.mockResolvedValueOnce({ status: 201, data: { question: created } });

		await submit();

		expect(axios.post).toHaveBeenCalledTimes(1);
		const [url, body] = axios.post.mock.calls[0];
		expect(url).toBe(QUESTIONS);
		expect(body).toEqual({
			type: "io.github.m-messer.engageed.mcq",
			prompt: "Select all",
			explanation: "",
			revealOnClose: false,
			content: { allowMultiple: true, options: [{ text: "A", correct: false }, { text: "B", correct: false }] },
		});
	});

	test("an existing single-choice question loads with the switch off, and switching it on PUTs allowMultiple true", async () => {
		const { axios } = await boot(editPath(q2.id));
		await editorReady();
		expect(allowMultipleSwitch().checked).toBe(false);

		allowMultipleSwitch().click();
		await settle();
		axios.put.mockResolvedValueOnce({ status: 200, data: { question: { ...q2, content: { ...q2.content, allowMultiple: true } } } });
		await submit();

		expect(axios.put).toHaveBeenCalledTimes(1);
		const [url, body] = axios.put.mock.calls[0];
		expect(url).toBe(questionUrl(q2.id));
		expect(body.content.allowMultiple).toBe(true);
		expect(body.content.options).toEqual(q2.content.options.map(({ id, text, correct }) => ({ id, text, correct })));
	});

	test("a stored select-all-that-apply question loads with the switch on, and switching it off PUTs allowMultiple false", async () => {
		const multi = mcqQuestion(4, { prompt: "Which are even?", content: { allowMultiple: true, options: mcqQuestion(4).content.options } });
		extra = [multi];
		const { axios } = await boot(editPath(multi.id), { questions: [q1, q2, q3, multi] });
		await editorReady();
		expect(allowMultipleSwitch().checked).toBe(true);

		allowMultipleSwitch().click();
		await settle();
		axios.put.mockResolvedValueOnce({ status: 200, data: { question: mcqQuestion(4, { prompt: "Which are even?" }) } });
		await submit();

		expect(axios.put).toHaveBeenCalledTimes(1);
		expect(axios.put.mock.calls[0][1].content.allowMultiple).toBe(false);
	});
});

describe("AC11: a signed-out visitor to a question page is sent to sign in and comes back afterwards", () => {
	async function signInAndReturn(state: Server, expectedReturnTo: string) {
		const link = document.querySelector<HTMLAnchorElement>("a[href^='/api/auth/login']");
		expect(link).not.toBeNull();
		const url = new URL(link!.getAttribute("href")!, "http://localhost");
		expect(url.searchParams.get("returnTo")).toBe(expectedReturnTo);
		wrapper?.unmount();
		document.body.innerHTML = "";
		return boot(url.searchParams.get("returnTo")!, { ...state, signedIn: true });
	}

	test("the edit page: no question is loaded while signed out, and sign-in returns to it", async () => {
		const { axios, router, state } = await boot(editPath(q2.id), { signedIn: false });
		expect(router.currentRoute.value.path).toBe("/");
		expect(axios.get.mock.calls.filter(([u]) => String(u).includes("/questions"))).toHaveLength(0);
		expect(document.body.textContent).not.toContain("Which are prime?");

		const after = await signInAndReturn(state, editPath(q2.id));
		await vi.waitFor(() => expect(after.router.currentRoute.value.path).toBe(editPath(q2.id)), { timeout: 5000 });
		await editorReady();
		expect(field(/^question$/i).value).toBe("Which are prime?");
	});

	test("the new-question page keeps its type through sign-in", async () => {
		const { router, state } = await boot(newPath, { signedIn: false });
		expect(router.currentRoute.value.path).toBe("/");
		const after = await signInAndReturn(state, newPath);
		await vi.waitFor(() => expect(after.router.currentRoute.value.fullPath).toBe(newPath), { timeout: 5000 });
		await editorReady();
		expect(optionTexts()).toHaveLength(2);
	});
});
