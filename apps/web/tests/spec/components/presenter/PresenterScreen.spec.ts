import type { PresenterScreen } from "@engageed/shared";
import { QUESTION_NEEDS_NEWER_PLUGIN } from "@engageed/shared";
import { mount, type VueWrapper } from "@vue/test-utils";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { type Component, defineComponent, h } from "vue";
import { createVuetify } from "vuetify";
import * as vuetifyComponents from "vuetify/components";
import * as directives from "vuetify/directives";
import { registerQuestionType } from "../../../../src/question-types";
import { bundledRegistry, heldEntry } from "../../../bundledEntries";
import { fakeWebPlugin, instructorComponents, studentComponents } from "../../../fakePlugins";
import { mcqFullView, mcqResults, mcqStudentView, PRESENTER_JOIN_CODE, PRESENTER_SESSION_ID, presenterScreen, screenQuestion, stamp, storedMcq } from "../../../presenterFixtures";
import { mcqQuestion } from "../../../questionFixtures";
import { accessibleName, settle, stubVisualViewport } from "../../../questions";

/*
 * F19, slice web-screen (ADR-017): the projector's screen. It takes a
 * presenter screen, and whether the page is reconnecting, and draws them
 * however the page got them: how to join between questions; the question on
 * screen with its answer count, as students see it until results are shown
 * or the answer is revealed; then the type's own results (with no answer
 * marked correct before reveal, and at most 5 groups) or its summary; the
 * explanation once revealed; and a sentence for a question it cannot show.
 * It waits for a question type to load, as the other shells do (F18a).
 *
 * `PresenterScreen.vue` in src/components/presenter takes the props `screen`
 * (a `PresenterScreen`) and `reconnecting` (a boolean). Found by a glob, so
 * the spec fails on its absence rather than on an import. Everything else is
 * found by text, role and accessible name.
 */

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const qr = vi.hoisted(() => ({ calls: [] as unknown[][] }));

vi.mock("qrcode", () => {
	const svg = "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>";
	const toString = async (...args: unknown[]) => {
		qr.calls.push(args);
		return svg;
	};
	const toDataURL = async (...args: unknown[]) => {
		qr.calls.push(args);
		return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
	};
	return { default: { toString, toDataURL }, toString, toDataURL };
});

const MODULE = "../../../../src/components/presenter/PresenterScreen.vue";
const modules = import.meta.glob<{ default: Component }>("../../../../src/components/presenter/PresenterScreen.vue");

async function presenterScreenComponent(): Promise<Component> {
	const load = modules[MODULE];
	expect(load, "src/components/presenter/PresenterScreen.vue").toBeDefined();
	const loaded = await load!();
	return loaded.default;
}

let wrapper: VueWrapper | undefined;

/**
 * Mounts the screen with a Vuetify of its own whose theme is dark, so a
 * projector that only followed the app's theme would show dark, and a theme
 * changed on one mount cannot carry into the next except as the projector keeps it.
 */
async function mountScreen(screen: PresenterScreen, reconnecting = false) {
	const component = await presenterScreenComponent();
	const vuetify = createVuetify({ components: vuetifyComponents, directives, theme: { defaultTheme: "dark" } });
	wrapper = mount(component, { props: { screen, reconnecting }, global: { plugins: [vuetify] }, attachTo: document.body });
	await settle();
	return wrapper;
}

async function showScreen(screen: PresenterScreen, reconnecting = false) {
	await wrapper!.setProps({ screen, reconnecting });
	await settle();
}

/** The page's text with its white space collapsed. */
function pageText(): string {
	const raw = document.body.textContent ?? "";
	return raw.split("\n").join(" ").split("\t").join(" ").split(" ").filter((part) => part !== "").join(" ");
}

/** Every name the page gives an element besides its text: labels, titles and alternative text. */
function attributeNames(): string[] {
	const names: string[] = [];
	for (const element of document.body.querySelectorAll("*")) {
		for (const attribute of ["aria-label", "title", "alt", "aria-description"]) {
			const value = element.getAttribute(attribute);
			if (value) {
				names.push(value);
			}
		}
		if (element.hasAttribute("aria-labelledby")) {
			names.push(accessibleName(element));
		}
	}
	return names;
}

function buttons(): HTMLButtonElement[] {
	return [...document.querySelectorAll<HTMLButtonElement>("button")];
}

/** The one button whose accessible name holds `words`, in any case. */
function buttonNaming(words: string): HTMLButtonElement {
	const found = buttons().filter((button) => accessibleName(button).toLowerCase().includes(words));
	expect(found, `one button whose name holds "${words}"`).toHaveLength(1);
	return found[0];
}

/** The QR code images on the page: an image whose alternative text names a QR code. */
function qrImages(): HTMLImageElement[] {
	return [...document.querySelectorAll<HTMLImageElement>("img")].filter((image) => (image.getAttribute("alt") ?? "").toLowerCase().includes("qr code"));
}

async function press(key: string, options: KeyboardEventInit = {}) {
	document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options }));
	await settle();
}

/** The theme the screen shows: that of its outermost themed element. */
function shownTheme(): string {
	const themed = document.body.querySelector(".v-theme--light, .v-theme--dark");
	if (!themed) {
		return "none";
	}
	return themed.classList.contains("v-theme--dark") ? "dark" : "light";
}

const joinUrl = () => `${window.location.origin}/join/${PRESENTER_JOIN_CODE}`;

// A type of its own, whose components record the props the screen gives them.

const FLAGGED_TYPE = "org.example.presenter-flagged";
const PLAIN_TYPE = "org.example.presenter-plain";

const seen = {
	answer: [] as Record<string, unknown>[],
	results: [] as Record<string, unknown>[],
	summary: [] as Record<string, unknown>[],
};

const FakeAnswer = defineComponent({
	props: { question: { type: Object, required: true }, modelValue: { type: Object, default: null }, idPrefix: { type: String, default: "" }, disabled: { type: Boolean, default: undefined } },
	setup(props) {
		return () => {
			seen.answer.push({ ...props });
			return h("p", { class: "fake-answer" }, "The type's answer");
		};
	},
});

const FakeResults = defineComponent({
	props: {
		question: { type: Object, required: true },
		results: { type: Object, required: true },
		idPrefix: { type: String, default: "" },
		showCorrect: { type: Boolean, default: undefined },
		groupLimit: { type: Number, default: undefined },
	},
	setup(props) {
		return () => {
			seen.results.push({ ...props });
			return h("p", { class: "fake-results" }, "The type's results");
		};
	},
});

const FakeSummary = defineComponent({
	props: { question: { type: Object, required: true }, idPrefix: { type: String, default: "" } },
	setup(props) {
		return () => {
			seen.summary.push({ ...props });
			return h("p", { class: "fake-summary" }, "The type's summary");
		};
	},
});

function fakeType(type: string, resultsHideCorrect: boolean) {
	const plugin = fakeWebPlugin(type, {
		loadStudentComponents: async () => studentComponents({ answer: FakeAnswer }),
		loadInstructorComponents: async () => instructorComponents({ results: FakeResults, summary: FakeSummary }),
	}, "Fake");
	return resultsHideCorrect ? { ...plugin, web: { ...plugin.web, resultsHideCorrect: true as const } } : plugin;
}

/** A stored question of a fake type: its content accepts "2". */
function fakeStored(type: string, explanation = "") {
	return { ...mcqQuestion(5), type, prompt: "Name a **prime**.", explanation, content: { answers: ["2"] } };
}

function fakeStudentView(stored: ReturnType<typeof fakeStored>) {
	return { kind: "student" as const, question: { id: stored.id, prompt: stored.prompt, type: stored.type, content: {} } };
}

function fakeFullView(stored: ReturnType<typeof fakeStored>, revealed: boolean) {
	return { kind: "full" as const, question: { ...stored, explanation: revealed ? stored.explanation : "" } };
}

function fakeResults(stored: ReturnType<typeof fakeStored>) {
	return { sessionId: PRESENTER_SESSION_ID, questionId: stored.id, type: stored.type, version: 1, responseCount: 3, answers: [{ text: "2", count: 3 }] };
}

const unregisters: (() => void)[] = [];

beforeAll(() => {
	unregisters.push(registerQuestionType(fakeType(FLAGGED_TYPE, true)));
	unregisters.push(registerQuestionType(fakeType(PLAIN_TYPE, false)));
});

afterAll(() => {
	for (const unregister of unregisters) {
		unregister();
	}
});

beforeEach(() => {
	document.body.innerHTML = "";
	qr.calls.length = 0;
	seen.answer.length = 0;
	seen.results.length = 0;
	seen.summary.length = 0;
	try {
		localStorage.clear();
	} catch {
		// No storage: nothing to clear.
	}
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	vi.restoreAllMocks();
});

const q1 = storedMcq(1, "What is **2 + 2**?", "Because *two and two* make four.");

describe("between questions", () => {
	test("says where to join, with the join code and a QR code of the join link", async () => {
		await mountScreen(presenterScreen());

		expect(pageText()).toContain(`Join at ${window.location.host}/join`);
		expect(pageText()).toContain(PRESENTER_JOIN_CODE);
		expect(qr.calls.map((call) => call[0])).toContain(joinUrl());
		expect(qrImages().length, "a QR code image").toBeGreaterThan(0);
		expect(qrImages()[0].getAttribute("src") ?? "").not.toBe("");
	});

	test("says an ended session has ended, and no longer how to join", async () => {
		await mountScreen(presenterScreen({ status: "ended", updatedAt: stamp(9) }));

		expect(pageText()).toContain("This session has ended");
		expect(pageText()).not.toContain("Join at");
	});

	test("says it is reconnecting only while the page says so", async () => {
		await mountScreen(presenterScreen(), true);
		expect(pageText()).toContain("Reconnecting…");

		await showScreen(presenterScreen(), false);
		expect(pageText()).not.toContain("Reconnecting");
	});
});

describe("a question as students see it", () => {
	const studentScreen = (overrides: Partial<Parameters<typeof screenQuestion>[0]> = {}) =>
		presenterScreen({ updatedAt: stamp(1), question: screenQuestion({ id: q1.id, view: mcqStudentView(q1), number: 3, ...overrides }) });

	test("shows its number and its prompt as Markdown", async () => {
		await mountScreen(studentScreen());

		expect(pageText()).toContain("Question 3");
		expect(document.body.querySelector("strong")?.textContent).toBe("2 + 2");
	});

	test("shows the type's answer, disabled, with every option and none marked correct", async () => {
		await mountScreen(studentScreen());

		const radios = [...document.querySelectorAll<HTMLInputElement>("input[type=\"radio\"]")];
		expect(radios).toHaveLength(2);
		expect(radios.every((radio) => radio.disabled)).toBe(true);
		expect(pageText()).toContain("Right 1");
		expect(pageText()).toContain("Wrong 1");
		expect(pageText()).not.toContain("Correct");
	});

	test("gives the type's answer the student content, the type's empty answer and disabled", async () => {
		const stored = fakeStored(FLAGGED_TYPE);
		await mountScreen(presenterScreen({ updatedAt: stamp(1), question: screenQuestion({ id: stored.id, view: fakeStudentView(stored) }) }));

		expect(document.body.querySelector(".fake-answer")).not.toBeNull();
		const props = seen.answer.at(-1)!;
		expect(props.disabled).toBe(true);
		expect(props.question).toMatchObject({ id: stored.id, content: {} });
		expect(props.modelValue).toMatchObject({ text: "" });
	});

	test("counts the answers in words, one answer in the singular", async () => {
		await mountScreen(studentScreen({ responseCount: 0 }));
		expect(pageText()).toContain("0 answers");

		await showScreen(studentScreen({ responseCount: 1 }));
		expect(pageText()).toContain("1 answer");
		expect(pageText()).not.toContain("1 answers");

		await showScreen(studentScreen({ responseCount: 27 }));
		expect(pageText()).toContain("27 answers");
	});

	test("says answers are closed once the question closes, and not while it is open", async () => {
		await mountScreen(studentScreen());
		expect(pageText()).not.toContain("Answers closed");

		await showScreen(studentScreen({ phase: "closed" }));
		expect(pageText()).toContain("Answers closed");
	});

	test("keeps a small join code and QR code in a corner, which Q hides and shows again", async () => {
		await mountScreen(studentScreen());
		expect(pageText()).toContain(PRESENTER_JOIN_CODE);
		const shownAtFirst = qrImages().length > 0;

		await press("q");
		expect(qrImages().length > 0).toBe(!shownAtFirst);

		await press("Q");
		expect(qrImages().length > 0).toBe(shownAtFirst);
	});

	test("shows no explanation", async () => {
		await mountScreen(studentScreen());

		expect(pageText()).not.toContain("two and two");
	});
});

describe("results shown", () => {
	const shownScreen = (revealed: boolean) =>
		presenterScreen({
			updatedAt: stamp(2),
			question: screenQuestion({
				id: q1.id,
				view: mcqFullView(q1, revealed),
				phase: revealed ? "closed" : "open",
				answerRevealed: revealed,
				resultsShown: true,
				responseCount: 4,
				results: mcqResults(q1, 3, 1),
			}),
		});

	test("before reveal shows the type's results with no option marked correct, in text or in any name", async () => {
		await mountScreen(shownScreen(false));

		expect(pageText(), "the results' counts").toContain("75%");
		expect(pageText()).not.toContain("Correct");
		for (const name of attributeNames()) {
			expect(name).not.toContain("Correct");
		}
	});

	test("before reveal, closed, still marks nothing correct", async () => {
		const closed = presenterScreen({
			updatedAt: stamp(2),
			question: screenQuestion({ id: q1.id, view: mcqFullView(q1, false), phase: "closed", resultsShown: true, responseCount: 4, results: mcqResults(q1, 3, 1) }),
		});
		await mountScreen(closed);

		expect(pageText()).toContain("75%");
		expect(pageText()).toContain("Answers closed");
		expect(pageText()).not.toContain("Correct");
	});

	test("after reveal marks the correct option and shows the explanation as Markdown", async () => {
		await mountScreen(shownScreen(true));

		expect(pageText()).toContain("75%");
		expect(pageText()).toContain("Correct");
		expect(document.body.querySelector("em")?.textContent).toBe("two and two");
	});

	test("gives the type's results showCorrect false before reveal and a group limit of 5", async () => {
		const stored = fakeStored(FLAGGED_TYPE);
		await mountScreen(presenterScreen({
			updatedAt: stamp(2),
			question: screenQuestion({ id: stored.id, view: fakeFullView(stored, false), resultsShown: true, responseCount: 3, results: fakeResults(stored) }),
		}));

		expect(document.body.querySelector(".fake-results")).not.toBeNull();
		const props = seen.results.at(-1)!;
		expect(props.showCorrect).toBe(false);
		expect(props.groupLimit).toBe(5);
		expect(props.question).toMatchObject({ id: stored.id });
		expect(props.results).toMatchObject({ questionId: stored.id, answers: [{ text: "2", count: 3 }] });
		expect(document.body.querySelector(".fake-summary"), "no summary before reveal").toBeNull();
	});

	test("gives the type's results showCorrect true once revealed, still with a group limit of 5", async () => {
		const stored = fakeStored(FLAGGED_TYPE);
		await mountScreen(presenterScreen({
			updatedAt: stamp(2),
			question: screenQuestion({ id: stored.id, view: fakeFullView(stored, true), phase: "closed", answerRevealed: true, resultsShown: true, responseCount: 3, results: fakeResults(stored) }),
		}));

		const props = seen.results.at(-1)!;
		expect(props.showCorrect).toBe(true);
		expect(props.groupLimit).toBe(5);
	});

	test("for a type that does not declare resultsHideCorrect, says results show once the answer is revealed, then shows them", async () => {
		const stored = fakeStored(PLAIN_TYPE);
		const screenOf = (revealed: boolean) => presenterScreen({
			updatedAt: stamp(revealed ? 3 : 2),
			question: screenQuestion({
				id: stored.id,
				view: fakeFullView(stored, revealed),
				phase: revealed ? "closed" : "open",
				answerRevealed: revealed,
				resultsShown: true,
				responseCount: 3,
				results: fakeResults(stored),
			}),
		});
		await mountScreen(screenOf(false));

		expect(pageText()).toContain("Results show here once the answer is revealed.");
		expect(document.body.querySelector(".fake-results")).toBeNull();
		expect(seen.results).toHaveLength(0);

		await showScreen(screenOf(true));
		expect(pageText()).not.toContain("Results show here once the answer is revealed.");
		expect(document.body.querySelector(".fake-results")).not.toBeNull();
		expect(seen.results.at(-1)!.showCorrect).toBe(true);
	});
});

describe("revealed with results hidden", () => {
	test("shows the type's summary, which marks the correct option, and not its results", async () => {
		await mountScreen(presenterScreen({
			updatedAt: stamp(3),
			question: screenQuestion({ id: q1.id, view: mcqFullView(q1, true), phase: "closed", answerRevealed: true, responseCount: 4 }),
		}));

		expect(pageText()).toContain("Correct");
		expect(pageText()).toContain("Right 1");
		expect(pageText(), "no results' percentages").not.toContain("%");
		expect(pageText()).toContain("4 answers");
		expect(pageText()).toContain("two and two");
	});

	test("gives the summary the question as the session pinned it", async () => {
		const stored = fakeStored(FLAGGED_TYPE, "Two is the only even prime.");
		await mountScreen(presenterScreen({
			updatedAt: stamp(3),
			question: screenQuestion({ id: stored.id, view: fakeFullView(stored, true), phase: "closed", answerRevealed: true }),
		}));

		expect(document.body.querySelector(".fake-summary")).not.toBeNull();
		expect(seen.summary.at(-1)!.question).toMatchObject({ id: stored.id, content: { answers: ["2"] } });
		expect(document.body.querySelector(".fake-results")).toBeNull();
		expect(pageText()).toContain("Two is the only even prime.");
	});
});

describe("a question it cannot show", () => {
	const unavailable = (reason: "notInstalled" | "needsNewerPlugin" | "unreadable") =>
		presenterScreen({
			updatedAt: stamp(1),
			question: screenQuestion({ id: q1.id, view: { kind: "unavailable", reason, prompt: "What is **2 + 2**?" }, responseCount: 2 }),
		});

	test("whose type is not installed: the prompt, the count and a sentence saying so", async () => {
		await mountScreen(unavailable("notInstalled"));

		expect(document.body.querySelector("strong")?.textContent).toBe("2 + 2");
		expect(pageText()).toContain("2 answers");
		expect(pageText()).toContain("installed");
	});

	test("that needs a newer plugin: the prompt and the sentence the app uses for it", async () => {
		await mountScreen(unavailable("needsNewerPlugin"));

		expect(document.body.querySelector("strong")?.textContent).toBe("2 + 2");
		expect(pageText()).toContain(QUESTION_NEEDS_NEWER_PLUGIN);
	});

	test("whose content its plugin refuses: the prompt and a sentence that it cannot be shown", async () => {
		await mountScreen(unavailable("unreadable"));

		expect(document.body.querySelector("strong")?.textContent).toBe("2 + 2");
		expect(pageText()).toContain("cannot be shown");
	});

	test("of a type this app does not have: the prompt and a sentence, never a crash", async () => {
		const stored = fakeStored("org.example.presenter-absent");
		await mountScreen(presenterScreen({ updatedAt: stamp(1), question: screenQuestion({ id: stored.id, view: fakeStudentView(stored) }) }));

		expect(pageText()).toContain("Name a");
		expect(pageText()).toContain("installed");
		expect(pageText()).not.toContain("Loading");
	});

	test("whose student content the type's schema refuses: the prompt and a sentence that it cannot be shown", async () => {
		const stored = fakeStored(FLAGGED_TYPE);
		const refused = { kind: "student" as const, question: { id: stored.id, prompt: stored.prompt, type: stored.type, content: { surprise: true } } };
		await mountScreen(presenterScreen({ updatedAt: stamp(1), question: screenQuestion({ id: stored.id, view: refused }) }));

		expect(pageText()).toContain("Name a");
		expect(pageText()).toContain("cannot be shown");
		expect(document.body.querySelector(".fake-answer")).toBeNull();
	});
});

describe("a type that is still loading", () => {
	const HELD_TYPE = "org.example.presenter-held";
	let unregisterHeld: (() => void) | undefined;

	afterEach(() => {
		unregisterHeld?.();
		unregisterHeld = undefined;
	});

	test("shows as loading, never as not installed, then as its type", async () => {
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const held = heldEntry(HELD_TYPE, "Held", {
			loadStudentComponents: async () => studentComponents({ answer: FakeAnswer }),
			loadInstructorComponents: async () => instructorComponents({ results: FakeResults, summary: FakeSummary }),
		});
		unregisterHeld = bundledRegistry().registerBundledQuestionType(held.entry);
		const stored = fakeStored(HELD_TYPE);

		await mountScreen(presenterScreen({ updatedAt: stamp(1), question: screenQuestion({ id: stored.id, view: fakeStudentView(stored) }) }));

		expect(pageText()).toContain("Name a");
		expect(pageText()).toContain("Loading");
		expect(pageText()).not.toContain("installed");
		expect(document.body.querySelector(".fake-answer")).toBeNull();

		const loading = bundledRegistry().loadQuestionTypes([HELD_TYPE]);
		held.succeed();
		await loading;
		await settle();

		expect(document.body.querySelector(".fake-answer")).not.toBeNull();
		expect(pageText()).not.toContain("Loading");
	});
});

describe("controls", () => {
	test("full screen, theme and QR code are buttons with accessible names, reachable by keyboard", async () => {
		await mountScreen(presenterScreen({ updatedAt: stamp(1), question: screenQuestion({ id: q1.id, view: mcqStudentView(q1) }) }));

		for (const words of ["full screen", "theme", "qr code"]) {
			const button = buttonNaming(words);
			expect(button.disabled, words).toBe(false);
			expect(button.tabIndex, words).toBeGreaterThanOrEqual(0);
		}
	});

	test("F and the full screen button ask for full screen, and F leaves it again", async () => {
		const request = vi.fn(async () => undefined);
		const exit = vi.fn(async () => undefined);
		Object.defineProperty(Element.prototype, "requestFullscreen", { value: request, configurable: true, writable: true });
		Object.defineProperty(document, "exitFullscreen", { value: exit, configurable: true, writable: true });
		try {
			await mountScreen(presenterScreen());

			await press("f");
			expect(request).toHaveBeenCalledTimes(1);

			buttonNaming("full screen").click();
			await settle();
			expect(request).toHaveBeenCalledTimes(2);

			Object.defineProperty(document, "fullscreenElement", { value: document.documentElement, configurable: true });
			await press("F");
			expect(exit).toHaveBeenCalledTimes(1);
		} finally {
			delete (Element.prototype as { requestFullscreen?: unknown }).requestFullscreen;
			delete (document as { exitFullscreen?: unknown }).exitFullscreen;
			delete (document as { fullscreenElement?: unknown }).fullscreenElement;
		}
	});

	test("a key pressed with Control, Alt or Meta is the browser's, not the projector's", async () => {
		const request = vi.fn(async () => undefined);
		Object.defineProperty(Element.prototype, "requestFullscreen", { value: request, configurable: true, writable: true });
		try {
			await mountScreen(presenterScreen());

			await press("f", { ctrlKey: true });
			await press("f", { metaKey: true });
			await press("f", { altKey: true });
			await press("t", { ctrlKey: true });

			expect(request).not.toHaveBeenCalled();
			expect(shownTheme()).toBe("light");
		} finally {
			delete (Element.prototype as { requestFullscreen?: unknown }).requestFullscreen;
		}
	});

	test("shows the light theme by default, even where the app's theme is dark", async () => {
		await mountScreen(presenterScreen());

		expect(shownTheme()).toBe("light");
	});

	test("T and the theme button switch the theme", async () => {
		await mountScreen(presenterScreen());

		await press("t");
		expect(shownTheme()).toBe("dark");

		buttonNaming("theme").click();
		await settle();
		expect(shownTheme()).toBe("light");

		await press("T");
		expect(shownTheme()).toBe("dark");
	});

	test("keeps the theme chosen for the next time the projector opens", async () => {
		await mountScreen(presenterScreen());
		await press("t");
		expect(shownTheme()).toBe("dark");
		wrapper!.unmount();
		wrapper = undefined;
		document.body.innerHTML = "";

		await mountScreen(presenterScreen());
		expect(shownTheme()).toBe("dark");
	});

	test("the QR code button hides and shows the corner QR code, as Q does", async () => {
		await mountScreen(presenterScreen({ updatedAt: stamp(1), question: screenQuestion({ id: q1.id, view: mcqStudentView(q1) }) }));
		const shownAtFirst = qrImages().length > 0;

		buttonNaming("qr code").click();
		await settle();
		expect(qrImages().length > 0).toBe(!shownAtFirst);

		buttonNaming("qr code").click();
		await settle();
		expect(qrImages().length > 0).toBe(shownAtFirst);
	});

	test("stops listening for keys once it is gone", async () => {
		const request = vi.fn(async () => undefined);
		Object.defineProperty(Element.prototype, "requestFullscreen", { value: request, configurable: true, writable: true });
		try {
			await mountScreen(presenterScreen());
			wrapper!.unmount();
			wrapper = undefined;

			await press("f");
			expect(request).not.toHaveBeenCalled();
		} finally {
			delete (Element.prototype as { requestFullscreen?: unknown }).requestFullscreen;
		}
	});
});

describe("announcing question changes", () => {
	/** The text of the page's polite live regions. */
	function politeText(): string {
		return [...document.querySelectorAll("[aria-live=\"polite\"], [role=\"status\"]")].map((region) => region.textContent ?? "").join(" ");
	}

	test("a polite live region says which question is now on screen", async () => {
		const q2 = storedMcq(2, "Which are prime?");
		await mountScreen(presenterScreen());

		await showScreen(presenterScreen({ updatedAt: stamp(1), question: screenQuestion({ id: q1.id, view: mcqStudentView(q1), number: 1 }) }));
		expect(politeText()).toContain("Question 1");

		await showScreen(presenterScreen({ updatedAt: stamp(2), question: screenQuestion({ id: q2.id, view: mcqStudentView(q2), number: 2 }) }));
		expect(politeText()).toContain("Question 2");
	});
});
