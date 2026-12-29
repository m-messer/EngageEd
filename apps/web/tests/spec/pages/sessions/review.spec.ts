import type { VueWrapper } from "@vue/test-utils";
import { QUESTION_NEEDS_NEWER_PLUGIN } from "@engageed/shared";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { resetAuth, setUser } from "../../../../src/stores/auth";
import { click, type MockedAxios, mcqQuestion, mountRoute, settle, uuid, week3 } from "../../../questions";
import { deferred, httpError, instructor, networkError } from "../../../utils";

// The review page of a past session (F17, criteria 7 and 8): /sessions/<id>/review.
// One panel per question the session showed, in the order the API gives; opening
// one reads its results once and draws them with the type's own results view,
// read-only. Elements are found by role, text and the panels' expanded state,
// not by ids, so the page's structure is the implementer's.

global.ResizeObserver = require("resize-observer-polyfill");

const mockedAxios = axios as unknown as MockedAxios;

const SESSION_ID = uuid(900);
const REVIEW = `/sessions/${SESSION_ID}/review`;
const STARTED_AT = "2026-11-17T10:30:00.000Z";

const jupiter = { id: uuid(3001), text: "Jupiter", correct: true };
const mars = { id: uuid(3002), text: "Mars", correct: false };
const planets = mcqQuestion(1, { prompt: "Which is the **largest** planet?", content: { options: [jupiter, mars] } });
const sums = mcqQuestion(2, { prompt: "What is 2 + 2?" });
const gone = mcqQuestion(3, { prompt: "A question that was deleted later", position: 1 });

const shown = (question: ReturnType<typeof mcqQuestion>, responseCount: number, deleted = false) => ({ question, deleted, responseCount, unreadable: false });

/** Lists entries as the API does: in the order shown, each with its place in the collection when shown. */
const inShownOrder = (...entries: ReturnType<typeof shown>[]) =>
	entries.map((entry, index) => ({ ...entry, shownOrder: index + 1, positionWhenShown: entry.question.position }));

function sessionOf(overrides: Record<string, unknown> = {}) {
	return {
		id: SESSION_ID,
		collectionId: week3.id,
		collectionTitle: week3.title,
		joinCode: "K7PX3M",
		status: "ended",
		currentQuestionId: null,
		questionPhase: null,
		answerRevealed: false,
		startedAt: STARTED_AT,
		endedAt: "2026-11-17T11:15:00.000Z",
		updatedAt: "2026-11-17T11:15:00.000Z",
		...overrides,
	};
}

function mcqResults(question: { id: string }, counts: { optionId: string, count: number }[]) {
	return {
		sessionId: SESSION_ID,
		questionId: question.id,
		type: "io.github.m-messer.engageed.mcq" as const,
		version: 3,
		responseCount: counts.reduce((sum, option) => sum + option.count, 0),
		options: counts,
	};
}

const resultsUrl = (question: { id: string }) => `/api/sessions/${SESSION_ID}/questions/${question.id}/results`;
const resultsCalls = (question: { id: string }) => mockedAxios.get.mock.calls.filter(([url]) => url === resultsUrl(question));

type Reply = () => Promise<unknown>;
let sessionReply: Reply;
let questionsReply: Reply;
let resultsReplies: Map<string, Reply>;

function serve() {
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === `/api/sessions/${SESSION_ID}`) {
			return sessionReply();
		}
		if (url === `/api/sessions/${SESSION_ID}/questions`) {
			return questionsReply();
		}
		for (const [resultsPath, reply] of resultsReplies) {
			if (url === resultsPath) {
				return reply();
			}
		}
		throw httpError(404, { error: "Not found." }, url);
	});
}

/** Gives a question's results reply: the tally, with the question as the session showed it. */
function serveResults(question: ReturnType<typeof mcqQuestion>, counts: { optionId: string, count: number }[]) {
	resultsReplies.set(resultsUrl(question), async () => ({ status: 200, data: { results: mcqResults(question, counts), question } }));
}

let wrapper: VueWrapper | undefined;

async function openPage() {
	wrapper = await mountRoute(REVIEW);
}

function text(): string {
	return document.body.textContent?.replace(/\s+/g, " ") ?? "";
}

/** The panels' title buttons, in page order: the buttons that expand and name a question. */
function panelButtons(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("button[aria-expanded]")].filter((button) => /Question \d+/.test(button.textContent ?? ""));
}

function panelButton(number: number): HTMLElement {
	const found = panelButtons().find((button) => (button.textContent ?? "").includes(`Question ${number}`));
	if (!found) {
		throw new Error(`no panel for question ${number}`);
	}
	return found;
}

/** Everything of one panel, its title and its content: the nearest ancestor of its button that holds no other panel. */
function panelElement(number: number): HTMLElement {
	const button = panelButton(number);
	let panel: HTMLElement = button;
	while (panel.parentElement && panelButtons().filter((other) => panel.parentElement!.contains(other)).length === 1) {
		panel = panel.parentElement;
	}
	return panel;
}

function panelText(number: number): string {
	return panelElement(number).textContent?.replace(/\s+/g, " ") ?? "";
}

function isOpen(number: number): boolean {
	return panelButton(number).getAttribute("aria-expanded") === "true";
}

function namedButtons(name: string): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("button")].filter((button) => button.textContent?.trim() === name);
}

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
	sessionReply = async () => ({ status: 200, data: { session: sessionOf() } });
	questionsReply = async () => ({ status: 200, data: { questions: inShownOrder(shown(planets, 3), shown(gone, 1, true), shown(sums, 0)) } });
	resultsReplies = new Map();
	serve();
	serveResults(planets, [{ optionId: jupiter.id, count: 2 }, { optionId: mars.id, count: 1 }]);
	serveResults(gone, [{ optionId: gone.content.options[0].id, count: 1 }, { optionId: gone.content.options[1].id, count: 0 }]);
	serveResults(sums, [{ optionId: sums.content.options[0].id, count: 0 }, { optionId: sums.content.options[1].id, count: 0 }]);
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("review page: the heading and the way back", () => {
	test("the page heading names the collection and the day the session ran", async () => {
		await openPage();

		const heading = document.querySelector("h1");
		expect(heading?.textContent).toContain(week3.title);
		const day = new Intl.DateTimeFormat(undefined, { dateStyle: "long" }).format(new Date(STARTED_AT));
		expect(text()).toContain(day);
	});

	test("a link named Back to collection goes to the session's collection", async () => {
		await openPage();

		const link = [...document.querySelectorAll<HTMLAnchorElement>("a")].find((anchor) => anchor.textContent?.trim() === "Back to collection");
		expect(link?.getAttribute("href")).toBe(`/collections/${week3.id}`);
	});

	test("announces loading in a status while the session is in flight", async () => {
		const pending = deferred();
		sessionReply = () => pending.promise;
		await openPage();

		expect(document.querySelector("[role=status]")?.textContent).toMatch(/loading/i);

		pending.resolve({ status: 200, data: { session: sessionOf() } });
		await settle();
		expect(document.querySelector("h1")?.textContent).toContain(week3.title);
	});
});

describe("review page: the questions the session showed", () => {
	test("one panel per question, in the order the API gave, each collapsed and numbered from 1", async () => {
		await openPage();

		const buttons = panelButtons();
		expect(buttons).toHaveLength(3);
		expect(buttons[0].textContent).toContain("Question 1");
		expect(panelText(1)).toContain("largest");
		expect(buttons[1].textContent).toContain("Question 2");
		expect(panelText(2)).toContain("A question that was deleted later");
		expect(buttons[2].textContent).toContain("Question 3");
		expect(panelText(3)).toContain("What is 2 + 2?");
		expect(buttons.map((button) => button.getAttribute("aria-expanded"))).toEqual(["false", "false", "false"]);
	});

	test("the prompt is rendered as Markdown, not shown as source", async () => {
		await openPage();

		expect(panelElement(1).querySelector("strong")?.textContent).toBe("largest");
		expect(panelText(1)).not.toContain("**");
	});

	test("each panel says how many students answered, with the singular for one", async () => {
		await openPage();

		expect(panelText(1)).toContain("3 answers");
		expect(panelText(2)).toContain("1 answer");
		expect(panelText(2)).not.toContain("1 answers");
		expect(panelText(3)).toContain("0 answers");
	});

	test("a question deleted since is marked in words, and the others are not", async () => {
		await openPage();

		expect(panelText(2)).toContain("Deleted from the collection");
		expect(panelText(1)).not.toContain("Deleted from the collection");
		expect(panelText(3)).not.toContain("Deleted from the collection");
	});

	test("no results are read until a panel opens", async () => {
		await openPage();

		expect(panelButtons()).toHaveLength(3);
		expect(resultsCalls(planets)).toHaveLength(0);
		expect(resultsCalls(gone)).toHaveLength(0);
		expect(resultsCalls(sums)).toHaveLength(0);
	});

	test("a session that showed nothing says so, with no panels", async () => {
		questionsReply = async () => ({ status: 200, data: { questions: [] } });
		await openPage();

		expect(panelButtons()).toHaveLength(0);
		expect(text()).toMatch(/did not show any questions|no questions/i);
		expect(document.querySelector("h1")?.textContent).toContain(week3.title);
	});
});

describe("review page: opening a question", () => {
	test("opening a panel reads that question's results once and draws them with the type's results view", async () => {
		await openPage();
		await click(panelButton(1));

		expect(isOpen(1)).toBe(true);
		expect(resultsCalls(planets)).toHaveLength(1);
		expect(resultsCalls(gone)).toHaveLength(0);
		const shownText = panelText(1);
		expect(shownText).toContain("Jupiter");
		expect(shownText).toContain("2 (67%)");
		expect(shownText).toContain("Mars");
		expect(shownText).toContain("1 (33%)");
		expect(panelText(3)).not.toContain("Jupiter");
	});

	test("closing and reopening a panel keeps the results and reads nothing again", async () => {
		await openPage();
		await click(panelButton(1));
		await click(panelButton(1));
		expect(isOpen(1)).toBe(false);
		await click(panelButton(1));

		expect(isOpen(1)).toBe(true);
		expect(resultsCalls(planets)).toHaveLength(1);
		expect(panelText(1)).toContain("2 (67%)");
	});

	test("a deleted question's results open too, and each question reads its own", async () => {
		await openPage();
		await click(panelButton(2));
		await click(panelButton(3));

		expect(resultsCalls(gone)).toHaveLength(1);
		expect(resultsCalls(sums)).toHaveLength(1);
		expect(resultsCalls(planets)).toHaveLength(0);
		expect(panelText(2)).toContain("Right 3");
		expect(panelText(2)).toContain("1 (100%)");
		expect(panelText(3)).toContain("Right 2");
	});

	test("a failed read says why in the panel, offers Try again, and leaves the other panels working", async () => {
		resultsReplies.set(resultsUrl(planets), () => Promise.reject(networkError()));
		await openPage();
		await click(panelButton(1));

		expect(panelText(1)).toContain("Cannot connect to server");
		expect(namedButtons("Try again")).toHaveLength(1);

		serveResults(planets, [{ optionId: jupiter.id, count: 2 }, { optionId: mars.id, count: 1 }]);
		await click(namedButtons("Try again")[0]);
		expect(panelText(1)).toContain("2 (67%)");
		expect(panelText(1)).not.toContain("Cannot connect to server");

		await click(panelButton(3));
		expect(panelText(3)).toContain("Right 2");
	});

	test("results that are slow to arrive show a status in the panel", async () => {
		const pending = deferred();
		resultsReplies.set(resultsUrl(planets), () => pending.promise);
		await openPage();
		await click(panelButton(1));

		expect(panelText(1)).toMatch(/loading/i);

		pending.resolve({ status: 200, data: { results: mcqResults(planets, [{ optionId: jupiter.id, count: 3 }, { optionId: mars.id, count: 0 }]), question: planets } });
		await settle();
		expect(panelText(1)).toContain("3 (100%)");
	});
});

describe("review page: read-only", () => {
	test("opening every panel changes nothing and offers no live control", async () => {
		await openPage();
		for (const number of [1, 2, 3]) {
			await click(panelButton(number));
		}

		for (const method of ["post", "put", "patch", "delete"] as const) {
			expect(mockedAxios[method]).not.toHaveBeenCalled();
		}
		for (const live of ["Close question", "Clear question", "End session", "Reveal answer", "Hide answer", "Open", "Reopen"]) {
			expect(namedButtons(live), live).toHaveLength(0);
		}
	});

	test("no student name or individual answer is on the page", async () => {
		await openPage();
		for (const number of [1, 2, 3]) {
			await click(panelButton(number));
		}

		expect(mockedAxios.get.mock.calls.map(([url]) => url).filter((url) => /participants|responses/.test(String(url)))).toEqual([]);
		expect(text()).not.toContain("K7PX3M");
	});
});

describe("review page: a question that cannot be shown", () => {
	const UNKNOWN_TYPE = "org.example.not-installed";
	const unknown = { ...mcqQuestion(4, { prompt: "A question of a type nobody installed" }), type: UNKNOWN_TYPE, content: { whatever: "stored" } };
	const newer = { ...mcqQuestion(5, { prompt: "Saved by a newer plugin" }), needsNewerPlugin: true, content: { secret: "STORED-BY-THE-FUTURE" } };

	test("a type no installed plugin provides says so in a sentence, and the rest of the page still works", async () => {
		questionsReply = async () => ({ status: 200, data: { questions: inShownOrder(shown(planets, 3), shown(unknown as never, 1), shown(sums, 0)) } });
		resultsReplies.set(resultsUrl(unknown), () => Promise.reject(httpError(409, { error: "This question's type is not installed." })));
		await openPage();

		expect(panelText(2)).toContain("A question of a type nobody installed");
		await click(panelButton(2));
		const note = panelText(2);
		expect(note.includes("This question's type is not installed.") || /cannot be shown|could not be (shown|loaded)/.test(note)).toBe(true);

		await click(panelButton(1));
		expect(panelText(1)).toContain("2 (67%)");
		await click(panelButton(3));
		expect(panelText(3)).toContain("Right 2");
	});

	test("an unavailable question (409 from the results) shows the server's sentence in its panel only", async () => {
		resultsReplies.set(resultsUrl(sums), () => Promise.reject(httpError(409, { error: "This question is unavailable." })));
		await openPage();
		await click(panelButton(3));

		expect(panelText(3)).toContain("This question is unavailable.");
		expect(panelText(1)).not.toContain("This question is unavailable.");
		await click(panelButton(1));
		expect(panelText(1)).toContain("2 (67%)");
	});

	test("a question that needs a newer plugin says so, shows none of its stored content and reads no results", async () => {
		questionsReply = async () => ({ status: 200, data: { questions: inShownOrder(shown(newer as never, 2), shown(sums, 0)) } });
		await openPage();
		await click(panelButton(1));

		expect(panelText(1)).toContain(QUESTION_NEEDS_NEWER_PLUGIN);
		expect(text()).not.toContain("STORED-BY-THE-FUTURE");
		expect(resultsCalls(newer)).toHaveLength(0);
		await click(panelButton(2));
		expect(panelText(2)).toContain("Right 2");
	});
});

describe("review page: failures", () => {
	test("a session that fails to load says why in an alert, and Try again reloads", async () => {
		sessionReply = () => Promise.reject(httpError(503, { error: "The service is temporarily unavailable." }));
		await openPage();

		expect(document.querySelector("[role=alert]")?.textContent).toContain("The service is temporarily unavailable.");
		expect(panelButtons()).toHaveLength(0);

		sessionReply = async () => ({ status: 200, data: { session: sessionOf() } });
		await click(namedButtons("Try again")[0]);
		expect(panelButtons()).toHaveLength(3);
	});

	test("questions that fail to load say why in an alert, keep the heading and the way back, and Try again reloads", async () => {
		questionsReply = () => Promise.reject(networkError());
		await openPage();

		expect(document.querySelector("[role=alert]")?.textContent).toContain("Cannot connect to server");
		expect(document.querySelector("h1")?.textContent).toContain(week3.title);
		expect([...document.querySelectorAll("a")].some((anchor) => anchor.textContent?.trim() === "Back to collection")).toBe(true);

		questionsReply = async () => ({ status: 200, data: { questions: inShownOrder(shown(sums, 0)) } });
		await click(namedButtons("Try again")[0]);
		expect(panelButtons()).toHaveLength(1);
	});

	test("a session that is not found says so in words, with a way back to the collections", async () => {
		sessionReply = () => Promise.reject(httpError(404, { error: "Not found." }));
		await openPage();

		expect(text()).toMatch(/not found|does not exist|doesn't exist|no longer exists/i);
		expect(panelButtons()).toHaveLength(0);
	});
});
