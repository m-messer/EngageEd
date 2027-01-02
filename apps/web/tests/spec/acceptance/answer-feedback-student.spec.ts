import { feedbackForMcq, type McqAnswer as Answer } from "@engageed/plugin-mcq";
import {
	type CurrentQuestionResponse,
	currentQuestionResponseSchema,
	QUESTION_CLOSED,
	type StudentQuestionEnvelope as StudentQuestion,
	studentQuestionEnvelopeSchema,
} from "@engageed/shared";
import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { StudentWatchHandlers } from "../../../src/realtime/studentSocket";
import { type MockedAxios, mountRoute, settle, stubVisualViewport, uuid } from "../../questions";
import { httpError } from "../../utils";

// Answer feedback, the student's view (criterion 12, ADR-011), written from
// the acceptance criteria and `currentQuestionResponseSchema` before any
// implementation. The question on screen is open or closed:
//
// - Closed: the student still sees the question, its prompt rendered by
//   RichText, with their own answer read-only (the type's answer component
//   disabled, no Send answer button), and a polite status saying it is closed.
//   No verdict while `feedback` is null.
// - Revealed (`feedback` set): the verdict in words and an icon, the type's
//   feedback component marking each option "Correct answer" and "Your choice"
//   in text, not by colour alone, and the explanation through RichText under
//   an "Explanation" heading when there is one.
// - Hidden again: those go; the closed question stays.
// - The page refetches GET /api/participants/me/question when session:state
//   changes the phase or the reveal, not only the question id.
//
// The join page is mounted on the real router. Only the network is faked:
// axios, behind a fake API that follows the contract (each body is parsed
// with `currentQuestionResponseSchema`, and the feedback comes from the
// multiple-choice plugin's own `feedbackForMcq`), and the student socket
// module, which hands the page's handlers to the test so it can push
// session:state.

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const live = vi.hoisted(() => ({
	watches: [] as { sessionId: string, handlers: StudentWatchHandlers }[],
}));

vi.mock("../../../src/realtime/studentSocket", () => ({
	watchAsStudent: (sessionId: string, handlers: StudentWatchHandlers) => {
		live.watches.push({ sessionId, handlers });
		return () => undefined;
	},
}));

const mockedAxios = axios as unknown as MockedAxios;

const CODE = "K7PX3M";
const SESSION_ID = "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35";
const ME = "/api/participants/me";
const ME_QUESTION = "/api/participants/me/question";
const ME_RESPONSE = "/api/participants/me/response";
const STARTED = "2026-11-26T10:00:00.000Z";

// The words of criterion 12. The verdicts are this spec's choice of wording.
const VERDICTS = {
	correct: "Correct",
	partlyCorrect: "Partly correct",
	incorrect: "Incorrect",
	unanswered: /^You didn[’']t answer\.?$/,
} as const;
const ALL_VERDICTS: (string | RegExp)[] = Object.values(VERDICTS);
const CORRECT_MARK = "Correct answer";
const CHOICE_MARK = "Your choice";
const EXPLANATION_HEADING = "Explanation";
const SEND = /^Send answer$/;

type Phase = "open" | "closed" | null;

type State = {
	sessionId: string
	status: "live" | "ended"
	currentQuestionId: string | null
	questionPhase: Phase
	answerRevealed: boolean
	resultsShown: boolean
	updatedAt: string
	qa: { open: boolean; slot: boolean; perMinute: number }
};

/** A stored multiple-choice question: what the API holds, with the right options and the explanation. */
type Stored = {
	id: string
	type: "io.github.m-messer.engageed.mcq"
	prompt: string
	explanation: string
	content: { allowMultiple: boolean, options: { id: string, text: string, correct: boolean }[] }
};

function stored(n: number, prompt: string, options: [string, boolean][], { allowMultiple = false, explanation = "" } = {}): Stored {
	return {
		id: uuid(1000 + n),
		type: "io.github.m-messer.engageed.mcq",
		prompt,
		explanation,
		content: { allowMultiple, options: options.map(([text, correct], i) => ({ id: uuid(2000 + n * 10 + i + 1), text, correct })) },
	};
}

const capital = stored(1, "Which city is the capital of France?", [["Paris", true], ["Lyon", false], ["Marseille", false]], {
	explanation: "The capital is on the **Seine**.",
});
const primes = stored(2, "Which numbers are prime?", [["Seven", true], ["Nine", false], ["Eleven", true]], { allowMultiple: true });
const poll = stored(3, "Which colour do you like best?", [["Teal", false], ["Amber", false]]);
const planets = stored(4, "Which planet is largest?", [["Jupiter", true], ["Mars", false]]);
const questions = [capital, primes, poll, planets];

/** As a student sees it: no correct flags, no explanation (`studentQuestionEnvelopeSchema`). */
function asStudent(question: Stored): StudentQuestion {
	return studentQuestionEnvelopeSchema.parse({
		id: question.id,
		type: question.type,
		prompt: question.prompt,
		content: { allowMultiple: question.content.allowMultiple, options: question.content.options.map(({ id, text }) => ({ id, text })) },
	});
}

function optionId(question: Stored, text: string): string {
	const found = question.content.options.find((option) => option.text === text);
	if (!found) {
		throw new Error(`no option ${text}`);
	}
	return found.id;
}

const answerOf = (question: Stored, ...texts: string[]): Answer => ({ type: "io.github.m-messer.engageed.mcq", optionIds: texts.map((text) => optionId(question, text)) });

type Server = {
	state: State
	/** This participant's stored answers, by question id. */
	answers: Map<string, Answer>
};

let server: Server;
let wrapper: VueWrapper | undefined;

/** What GET me/question answers for the server's state, following the contract (ADR-011). */
function currentQuestionBody(): CurrentQuestionResponse {
	const { state } = server;
	const onScreen = state.status === "live" ? questions.find((question) => question.id === state.currentQuestionId) ?? null : null;
	const answer = onScreen ? server.answers.get(onScreen.id) ?? null : null;
	const revealed = onScreen !== null && state.questionPhase === "closed" && state.answerRevealed;
	return currentQuestionResponseSchema.parse({
		question: onScreen ? asStudent(onScreen) : null,
		phase: onScreen ? state.questionPhase : null,
		answer,
		feedback: revealed ? { ...feedbackForMcq(onScreen.content, answer), explanation: onScreen.explanation } : null,
	});
}

function serve() {
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === ME) {
			return {
				status: 200,
				data: {
					participant: { id: "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b", displayName: "Sam" },
					session: { ...server.state, joinCode: CODE, collectionTitle: "Week 3 quiz" },
				},
			};
		}
		if (url === ME_QUESTION) {
			return { status: 200, data: currentQuestionBody() };
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	mockedAxios.put.mockImplementation(async (url: string, body: { questionId: string, answer: Answer }) => {
		if (url !== ME_RESPONSE) {
			throw httpError(404, { error: "Not found." }, url);
		}
		const { state } = server;
		if (state.status !== "live" || state.currentQuestionId !== body.questionId || state.questionPhase !== "open") {
			throw httpError(409, { error: QUESTION_CLOSED }, url);
		}
		server.answers.set(body.questionId, body.answer);
		return { status: 200, data: { answer: body.answer, updatedAt: later(state.updatedAt, 500) } };
	});
}

const later = (iso: string, ms = 1000) => new Date(Date.parse(iso) + ms).toISOString();

/** The instructor moves the session: the API moves updatedAt on and pushes session:state. */
async function change(changes: Partial<Omit<State, "sessionId" | "updatedAt">>) {
	server.state = { ...server.state, ...changes, updatedAt: later(server.state.updatedAt) };
	const watch = live.watches.at(-1);
	if (!watch) {
		throw new Error("the page is not watching the session");
	}
	watch.handlers.onState({ ...server.state });
	await settle();
}

const open = (question: Stored) => change({ currentQuestionId: question.id, questionPhase: "open", answerRevealed: false });
const close = (revealed = false) => change({ questionPhase: "closed", answerRevealed: revealed });
const reveal = () => change({ answerRevealed: true });
const hide = () => change({ answerRevealed: false });

/** Opens the join link for a browser that has joined, with the session as given. */
async function boot(state: Partial<State> = {}, answers: [Stored, Answer][] = []) {
	server = {
		state: { sessionId: SESSION_ID, status: "live", currentQuestionId: null, questionPhase: null, answerRevealed: false, resultsShown: false, updatedAt: STARTED, qa: { open: false, slot: false, perMinute: 5 }, ...state },
		answers: new Map(answers.map(([question, answer]) => [question.id, answer])),
	};
	serve();
	wrapper = await mountRoute(`/join/${CODE}`);
	await vi.waitFor(() => expect(live.watches.length, "the page watches the session").toBeGreaterThan(0));
	await settle();
}

/** Boots with a question open and the student's answer sent from the page. */
async function answered(question: Stored, ...texts: string[]) {
	await boot();
	await open(question);
	for (const text of texts) {
		choice(text).click();
		await settle();
	}
	control(SEND).click();
	await settle();
	expect(server.answers.get(question.id), "the answer was sent").toEqual(answerOf(question, ...texts));
}

// Accessibility-tree style queries.

function isHidden(el: Element): boolean {
	for (let node: Element | null = el; node; node = node.parentElement) {
		if (node.getAttribute("aria-hidden") === "true") {
			return true;
		}
		if (node instanceof HTMLElement && (node.style.display === "none" || node.hidden)) {
			return true;
		}
	}
	return false;
}

/** Text a screen reader hears but nobody sees: it cannot be what tells a sighted student. */
function isScreenReaderOnly(el: Element): boolean {
	return el.closest(".d-sr-only, .v-sr-only, .sr-only") !== null;
}

const normal = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim();

function accessibleName(el: Element): string {
	const labelledBy = el.getAttribute("aria-labelledby");
	if (labelledBy) {
		const text = normal(labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" "));
		if (text) {
			return text;
		}
	}
	const ariaLabel = el.getAttribute("aria-label")?.trim();
	if (ariaLabel) {
		return ariaLabel;
	}
	if (el instanceof HTMLInputElement) {
		return [...(el.labels ?? [])].map((label) => normal(label.textContent)).find(Boolean) ?? "";
	}
	return normal(el.textContent);
}

function controls(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("button, a[href], [role=button]")].filter((el) => !isHidden(el));
}

function queryControl(name: RegExp): HTMLElement | undefined {
	return controls().find((el) => name.test(accessibleName(el)));
}

function control(name: RegExp): HTMLElement {
	const found = queryControl(name);
	if (!found) {
		throw new Error(`no control named ${name}; have: ${controls().map((el) => JSON.stringify(accessibleName(el))).join(", ")}`);
	}
	return found;
}

function choices(): HTMLInputElement[] {
	return [...document.querySelectorAll<HTMLInputElement>("input[type=radio], input[type=checkbox]")].filter((el) => !isHidden(el));
}

/** The option's radio or checkbox, named by its text (a mark may follow the text in its name). */
function choice(text: string): HTMLInputElement {
	const found = choices().find((el) => accessibleName(el) === text || accessibleName(el).startsWith(`${text} `));
	if (!found) {
		throw new Error(`no option named "${text}"; have: ${choices().map((el) => JSON.stringify(accessibleName(el))).join(", ")}`);
	}
	return found;
}

function headings(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6, [role=heading]")].filter((el) => !isHidden(el));
}

function heading(name: string): HTMLElement | undefined {
	return headings().find((el) => normal(el.textContent) === name);
}

/** The status regions' text: role=status, or aria-live=polite. */
function politeStatus(): string {
	return [...document.querySelectorAll("[role=status], [aria-live=polite]")].map((el) => normal(el.textContent)).join(" ");
}

function mainText(): string {
	return normal((document.querySelector("main") ?? document.body).textContent);
}

/** The deepest visible element whose whole text is `text`. */
function exactly(text: string | RegExp): HTMLElement | null {
	const matches = (el: Element) => (typeof text === "string" ? normal(el.textContent) === text : text.test(normal(el.textContent)));
	const all = [...document.body.querySelectorAll<HTMLElement>("*")].filter((el) => matches(el) && !isHidden(el));
	return all.find((el) => ![...el.children].some(matches)) ?? null;
}

/** The verdict shown, if any, as one of the criterion's words. */
function verdictsShown(): (string | RegExp)[] {
	return ALL_VERDICTS.filter((verdict) => exactly(verdict) !== null);
}

/**
 * The verdict is in words and has an icon beside it, so it is not told by
 * colour alone: an icon in the verdict's own block, which holds no answer control.
 */
function expectVerdict(verdict: string | RegExp) {
	const words = exactly(verdict);
	expect(words, `the verdict "${verdict}" is shown in words`).not.toBeNull();
	expect(isScreenReaderOnly(words!), "the verdict's words are visible").toBe(false);
	expect(verdictsShown(), "only one verdict is shown").toEqual([verdict]);
	let hasIcon = false;
	for (let node: Element | null = words, level = 0; node && level < 5; node = node.parentElement, level++) {
		if (node.querySelector("input, button")) {
			break;
		}
		if (node.querySelector(".v-icon, svg, [class*='mdi-']")) {
			hasIcon = true;
			break;
		}
	}
	expect(hasIcon, `the verdict "${verdict}" has an icon beside it`).toBe(true);
}

/** The visible elements that hold this option's text and no other option's: where its marks go. */
function optionScopes(question: Stored, text: string): Element[] {
	const others = question.content.options.map((option) => option.text).filter((other) => other !== text);
	return [...document.body.querySelectorAll("*")].filter((el) => {
		const content = el.textContent ?? "";
		return !isHidden(el) && content.includes(text) && !others.some((other) => content.includes(other));
	});
}

/** The option carries this mark in visible text beside it. */
function isMarked(question: Stored, text: string, mark: string): boolean {
	return optionScopes(question, text).some((scope) =>
		[...scope.querySelectorAll("*"), scope].some((el) =>
			normal(el.textContent).includes(mark)
			&& ![...el.children].some((child) => normal(child.textContent).includes(mark))
			&& !isHidden(el)
			&& !isScreenReaderOnly(el)));
}

/** Each option of the question carries exactly the marks given. */
function expectMarks(question: Stored, marks: Record<string, string[]>) {
	for (const option of question.content.options) {
		const expected = marks[option.text] ?? [];
		for (const mark of [CORRECT_MARK, CHOICE_MARK]) {
			expect(isMarked(question, option.text, mark), `"${option.text}" ${expected.includes(mark) ? "is" : "is not"} marked "${mark}"`)
				.toBe(expected.includes(mark));
		}
	}
}

/** Nothing of the feedback is on the page: no verdict, no marks, no explanation. */
function expectNoFeedback() {
	expect(verdictsShown(), "no verdict").toEqual([]);
	expect(mainText()).not.toContain(CORRECT_MARK);
	expect(mainText()).not.toContain(CHOICE_MARK);
	expect(heading(EXPLANATION_HEADING), "no explanation").toBeUndefined();
}

/** The closed question: prompt still shown, the student's own answer read-only, no Send answer, "closed" announced politely. */
function expectClosedQuestion(question: Stored, chosen: string[]) {
	expect(heading("Question"), "the Question heading stays").toBeDefined();
	expect(mainText()).toContain(question.prompt);
	expect(choices().length, "the type's answer component still shows the options").toBe(question.content.options.length);
	for (const option of question.content.options) {
		const input = choice(option.text);
		expect(input.disabled, `"${option.text}" is read-only`).toBe(true);
		expect(input.checked, `"${option.text}" ${chosen.includes(option.text) ? "is" : "is not"} the student's choice`).toBe(chosen.includes(option.text));
	}
	expect(queryControl(SEND), "there is no Send answer button").toBeUndefined();
	expect(politeStatus()).toMatch(/\bclosed\b/i);
}

const questionFetches = () => mockedAxios.get.mock.calls.filter(([url]) => url === ME_QUESTION).length;
const responsePuts = () => mockedAxios.put.mock.calls.filter(([url]) => url === ME_RESPONSE).length;

beforeEach(() => {
	document.body.innerHTML = "";
	live.watches.length = 0;
	mockedAxios.get.mockReset();
	mockedAxios.put.mockReset();
	mockedAxios.post.mockReset();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("criterion 12: the question closes and stays on the student's screen", () => {
	test("closing refetches me/question, and the student sees the prompt, their answer read-only, no Send answer and \"closed\" announced", async () => {
		await answered(capital, "Lyon");
		const before = questionFetches();

		await close();

		expect(questionFetches(), "the phase change refetches me/question").toBeGreaterThan(before);
		expectClosedQuestion(capital, ["Lyon"]);
	});

	test("while feedback is null there is no verdict, no mark and no explanation", async () => {
		await answered(capital, "Lyon");

		await close();

		expectNoFeedback();
	});

	test("a student who sent nothing sees the closed question with nothing chosen, and cannot send", async () => {
		await boot();
		await open(capital);
		choice("Paris").click();
		await settle();

		await close();

		expectClosedQuestion(capital, []);
		expect(responsePuts(), "nothing was sent").toBe(0);
	});

	test("the prompt of the closed question still renders through RichText", async () => {
		const markdown = stored(5, "Which is **bold**?", [["Yes", true], ["No", false]]);
		questions.push(markdown);
		try {
			await answered(markdown, "Yes");
			await close();

			await vi.waitFor(() => expect([...document.querySelectorAll("strong")].map((el) => el.textContent)).toContain("bold"), { timeout: 5000 });
			expect(mainText()).not.toContain("**bold**");
		} finally {
			questions.pop();
		}
	});

	test("a student who reloads while the question is closed sees it closed with their answer", async () => {
		await boot({ currentQuestionId: capital.id, questionPhase: "closed" }, [[capital, answerOf(capital, "Marseille")]]);

		expectClosedQuestion(capital, ["Marseille"]);
		expectNoFeedback();
	});
});

describe("criterion 12: the answer is revealed", () => {
	test("revealing refetches me/question and shows the verdict in words and an icon", async () => {
		await answered(capital, "Paris");
		await close();
		const before = questionFetches();

		await reveal();

		expect(questionFetches(), "the reveal refetches me/question").toBeGreaterThan(before);
		expectVerdict(VERDICTS.correct);
	});

	test("a wrong single choice: \"Incorrect\", the right option marked \"Correct answer\" and the student's marked \"Your choice\"", async () => {
		await answered(capital, "Lyon");
		await close();

		await reveal();

		expectVerdict(VERDICTS.incorrect);
		expectMarks(capital, { Paris: [CORRECT_MARK], Lyon: [CHOICE_MARK] });
	});

	test("a right single choice: \"Correct\", and that option marked both \"Correct answer\" and \"Your choice\"", async () => {
		await answered(capital, "Paris");
		await close();

		await reveal();

		expectVerdict(VERDICTS.correct);
		expectMarks(capital, { Paris: [CORRECT_MARK, CHOICE_MARK] });
	});

	test("select-all with some of the right set: \"Partly correct\", each choice and each right option marked", async () => {
		await answered(primes, "Seven", "Nine");
		await close();

		await reveal();

		expectVerdict(VERDICTS.partlyCorrect);
		expectMarks(primes, { Seven: [CORRECT_MARK, CHOICE_MARK], Nine: [CHOICE_MARK], Eleven: [CORRECT_MARK] });
	});

	test("a student who sent nothing: \"You didn't answer\", and the right option is still marked", async () => {
		await boot();
		await open(capital);
		await close();

		await reveal();

		expectVerdict(VERDICTS.unanswered);
		expectMarks(capital, { Paris: [CORRECT_MARK] });
	});

	test("an answer to a poll is ungraded: no verdict and no \"Correct answer\" mark, but the student's choice is marked", async () => {
		await answered(poll, "Amber");
		await close();

		await reveal();

		await vi.waitFor(() => expect(isMarked(poll, "Amber", CHOICE_MARK), "the choice is marked once the feedback shows").toBe(true));
		expect(verdictsShown(), "no verdict for an ungraded answer").toEqual([]);
		expectMarks(poll, { Amber: [CHOICE_MARK] });
	});

	test("the explanation renders through RichText under an \"Explanation\" heading", async () => {
		await answered(capital, "Lyon");
		await close();

		await reveal();

		const explanationHeading = heading(EXPLANATION_HEADING);
		expect(explanationHeading, "an Explanation heading").toBeDefined();
		await vi.waitFor(() => expect([...document.querySelectorAll("strong")].map((el) => el.textContent)).toContain("Seine"), { timeout: 5000 });
		expect(mainText()).toContain("The capital is on the");
		expect(mainText()).not.toContain("**Seine**");
		const seine = [...document.querySelectorAll("strong")].find((el) => el.textContent === "Seine")!;
		expect(explanationHeading!.compareDocumentPosition(seine) & Node.DOCUMENT_POSITION_FOLLOWING, "the explanation follows its heading").toBeTruthy();
	});

	test("raw HTML in an explanation shows as text, never as elements", async () => {
		const html = stored(6, "Pick one", [["Alpha", true], ["Beta", false]], { explanation: "Use <b>this</b> <img src=x onerror=\"window.__xss=1\">" });
		questions.push(html);
		try {
			await answered(html, "Alpha");
			await close();

			await reveal();

			expect(heading(EXPLANATION_HEADING), "an Explanation heading").toBeDefined();
			await vi.waitFor(() => expect(mainText()).toContain("<b>this</b>"), { timeout: 5000 });
			expect(document.querySelector("img[src='x']")).toBeNull();
			expect([...document.querySelectorAll("b")].map((el) => el.textContent)).not.toContain("this");
		} finally {
			questions.pop();
		}
	});

	test("with no explanation there is no Explanation heading, but the verdict and marks show", async () => {
		await answered(planets, "Mars");
		await close();

		await reveal();

		expectVerdict(VERDICTS.incorrect);
		expectMarks(planets, { Jupiter: [CORRECT_MARK], Mars: [CHOICE_MARK] });
		expect(heading(EXPLANATION_HEADING)).toBeUndefined();
	});

	test("revealed, the question stays closed: the answer is read-only and there is no Send answer", async () => {
		await answered(capital, "Lyon");
		await close();

		await reveal();

		expectClosedQuestion(capital, ["Lyon"]);
	});

	test("a question that closes already revealed (reveal on close) shows the feedback at once", async () => {
		await answered(capital, "Lyon");

		await close(true);

		expectVerdict(VERDICTS.incorrect);
		expectMarks(capital, { Paris: [CORRECT_MARK], Lyon: [CHOICE_MARK] });
	});

	test("a student who reloads after the reveal gets the feedback", async () => {
		await boot({ currentQuestionId: capital.id, questionPhase: "closed", answerRevealed: true }, [[capital, answerOf(capital, "Lyon")]]);

		expectVerdict(VERDICTS.incorrect);
		expectMarks(capital, { Paris: [CORRECT_MARK], Lyon: [CHOICE_MARK] });
		expect(heading(EXPLANATION_HEADING)).toBeDefined();
	});
});

describe("criterion 12: the answer is hidden again", () => {
	test("hiding refetches, and the verdict, marks and explanation go while the closed question stays", async () => {
		await answered(capital, "Lyon");
		await close();
		await reveal();
		expectVerdict(VERDICTS.incorrect);
		const before = questionFetches();

		await hide();

		expect(questionFetches(), "the hide refetches me/question").toBeGreaterThan(before);
		expectNoFeedback();
		expectClosedQuestion(capital, ["Lyon"]);
	});

	test("revealing again after a hide shows the feedback again", async () => {
		await answered(capital, "Lyon");
		await close();
		await reveal();
		await hide();

		await reveal();

		expectVerdict(VERDICTS.incorrect);
		expectMarks(capital, { Paris: [CORRECT_MARK], Lyon: [CHOICE_MARK] });
	});
});

describe("criterion 12: the next question", () => {
	test("opening the next question shows it open and answerable, with no feedback from the last", async () => {
		await answered(capital, "Lyon");
		await close();
		await reveal();

		await open(planets);

		expect(mainText()).toContain(planets.prompt);
		expect(mainText()).not.toContain(capital.prompt);
		expectNoFeedback();
		expect(choices().every((input) => !input.disabled && !input.checked), "the options are enabled and nothing is chosen").toBe(true);
		choice("Jupiter").click();
		await settle();
		control(SEND).click();
		await settle();
		expect(server.answers.get(planets.id)).toEqual(answerOf(planets, "Jupiter"));
		expect(politeStatus()).not.toMatch(/\bclosed\b/i);
	});

	test("reopening the same closed question (same id, phase open) refetches and makes it answerable again", async () => {
		await answered(capital, "Lyon");
		await close();
		await reveal();
		const before = questionFetches();

		await open(capital);

		expect(questionFetches(), "the phase change refetches me/question").toBeGreaterThan(before);
		expectNoFeedback();
		const lyon = choice("Lyon");
		expect(lyon.checked, "the answer already sent is still chosen").toBe(true);
		expect(choices().every((input) => !input.disabled), "the options are enabled").toBe(true);
		choice("Paris").click();
		await settle();
		control(SEND).click();
		await settle();
		expect(server.answers.get(capital.id)).toEqual(answerOf(capital, "Paris"));
	});
});
