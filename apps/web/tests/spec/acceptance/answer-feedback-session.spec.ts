import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SessionWatchHandlers } from "../../../src/realtime/sessionSocket";
import { resetAuth, setUser } from "../../../src/stores/auth";
import { accessibleName, mcqQuestion, type McqFixture, type MockedAxios, mountRoute, settle, stubVisualViewport, uuid, week3 } from "../../questions";
import { deferred, httpError, instructor } from "../../utils";

// Answer feedback, the instructor's session page (criterion 11, ADR-011),
// written from the acceptance criteria and packages/shared/src/sessions.ts
// before any implementation. The question on screen is open or closed:
//
// - While it is open, "Close question" posts { questionId } (the question on
//   screen) to POST /api/sessions/:id/close-question. The question stays on
//   screen: its item says "Closed" in text instead of "Open now".
// - While it is closed, "Reveal answer" puts { questionId, revealed: true }
//   to PUT /api/sessions/:id/answer-revealed, or "Hide answer" puts
//   { questionId, revealed: false } when the answer is revealed, and the item says
//   "Answer revealed" while it is. The question's own Open button reopens it,
//   and "Clear question" puts { questionId: null } to current-question.
// - session:state pushes carry questionPhase and answerRevealed, so a close
//   or reveal made in another tab shows here.
//
// Only the two network boundaries are faked: axios, through a fake API that
// holds the session, and the Socket.IO module, which hands the page's
// handlers to the test. Controls are found by role and accessible name.

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const live = vi.hoisted(() => ({
	watches: [] as { sessionId: string, handlers: SessionWatchHandlers }[],
}));

vi.mock("../../../src/realtime/sessionSocket", () => ({
	watchSession: (sessionId: string, handlers: SessionWatchHandlers) => {
		live.watches.push({ sessionId, handlers });
		return () => undefined;
	},
}));

vi.mock("qrcode", () => ({
	default: { toString: async () => "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>" },
}));

const mockedAxios = axios as unknown as MockedAxios;

type Phase = "open" | "closed" | null;

type SessionFixture = {
	id: string
	collectionId: string
	collectionTitle: string
	joinCode: string
	status: "live" | "ended"
	currentQuestionId: string | null
	questionPhase: Phase
	answerRevealed: boolean
	resultsShown: boolean
	startedAt: string
	endedAt: string | null
	updatedAt: string
	qa: { enabled: boolean; perMinute: number }
};

const SESSION_ID = uuid(900);
const PAGE = `/sessions/${SESSION_ID}`;
const SESSION = `/api/sessions/${SESSION_ID}`;
const CURRENT = `${SESSION}/current-question`;
const CLOSE = `${SESSION}/close-question`;
const REVEALED = `${SESSION}/answer-revealed`;
const PINS = `${SESSION}/pins`;
const QUESTIONS = `/api/collections/${week3.id}/questions`;

const q1 = mcqQuestion(1, { prompt: "Which planet is largest?" });
const q2 = mcqQuestion(2, { prompt: "Which are prime?", revealOnClose: true });
const q3 = mcqQuestion(3, { prompt: "Pick a colour" });
const questions = [q1, q2, q3];

const NO_OPEN_QUESTION = "There is no open question to close.";
const NOT_CLOSED = "The answer can only be revealed or hidden while the question is closed.";

function sessionOf(overrides: Partial<SessionFixture> = {}): SessionFixture {
	return {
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
		...overrides,
	};
}

/** As the API does on every change: moves updatedAt forward. */
const later = (iso: string, ms = 1000) => new Date(Date.parse(iso) + ms).toISOString();

/** The session as the fake API holds it. */
let server: SessionFixture;

function respond() {
	return { status: 200, data: { session: { ...server } } };
}

function resultsFor(question: McqFixture) {
	return {
		results: {
			sessionId: SESSION_ID,
			questionId: question.id,
			version: 1,
			responseCount: 0,
			type: "io.github.m-messer.engageed.mcq",
			options: question.content.options.map((option) => ({ optionId: option.id, count: 0 })),
		},
		question,
	};
}

/** The fake API, following the contract's rules for each move. */
function serve() {
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === SESSION) {
			return respond();
		}
		if (url === QUESTIONS) {
			return { status: 200, data: { questions } };
		}
		if (url === PINS) {
			return { status: 200, data: { pins: [] } };
		}
		const question = questions.find((candidate) => url === `${SESSION}/questions/${candidate.id}/results`);
		if (question) {
			return { status: 200, data: resultsFor(question) };
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	mockedAxios.post.mockImplementation(async (url: string, body: unknown) => {
		if (url === CLOSE) {
			expect(body).toEqual({ questionId: expect.any(String) });
			const named = (body as { questionId: string }).questionId;
			if (server.status !== "live" || server.questionPhase !== "open" || server.currentQuestionId !== named) {
				throw httpError(409, { error: NO_OPEN_QUESTION }, url);
			}
			const question = questions.find((candidate) => candidate.id === server.currentQuestionId);
			server = { ...server, questionPhase: "closed", answerRevealed: question?.revealOnClose ?? false, updatedAt: later(server.updatedAt) };
			return respond();
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	mockedAxios.put.mockImplementation(async (url: string, body: Record<string, unknown>) => {
		if (url === CURRENT) {
			const questionId = body.questionId as string | null;
			server = {
				...server,
				currentQuestionId: questionId,
				questionPhase: questionId === null ? null : "open",
				answerRevealed: false,
				updatedAt: later(server.updatedAt),
			};
			return respond();
		}
		if (url === REVEALED) {
			if (server.status !== "live" || server.questionPhase !== "closed" || server.currentQuestionId !== body.questionId) {
				throw httpError(409, { error: NOT_CLOSED }, url);
			}
			server = { ...server, answerRevealed: body.revealed as boolean, updatedAt: later(server.updatedAt) };
			return respond();
		}
		throw httpError(404, { error: "Not found." }, url);
	});
}

let wrapper: VueWrapper | undefined;

async function openPage(session: SessionFixture) {
	server = session;
	serve();
	wrapper = await mountRoute(PAGE);
	await settle();
}

const lastWatch = () => live.watches.at(-1)!;

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
	live.watches.length = 0;
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

// Accessibility-tree style queries.

function isHidden(element: Element): boolean {
	for (let node: Element | null = element; node; node = node.parentElement) {
		if (node.getAttribute("aria-hidden") === "true") {
			return true;
		}
		if (node instanceof HTMLElement && (node.style.display === "none" || node.hidden)) {
			return true;
		}
	}
	return false;
}

function controls(scope: ParentNode = document): HTMLElement[] {
	return [...scope.querySelectorAll<HTMLElement>("button, a[href], [role=button]")].filter((element) => !isHidden(element));
}

function queryControl(name: string, scope: ParentNode = document): HTMLElement | undefined {
	return controls(scope).find((element) => accessibleName(element).replace(/\s+/g, " ") === name);
}

function control(name: string, scope: ParentNode = document): HTMLElement {
	const found = queryControl(name, scope);
	if (!found) {
		throw new Error(`no control named "${name}"; have: ${controls(scope).map((element) => JSON.stringify(accessibleName(element))).join(", ")}`);
	}
	return found;
}

async function press(name: string) {
	control(name).click();
	await settle();
}

/** The innermost list item that holds the question's prompt. */
function itemFor(question: McqFixture): HTMLElement {
	const items = [...document.querySelectorAll<HTMLElement>("li")].filter((li) => !isHidden(li) && li.textContent?.includes(question.prompt));
	const item = items.find((li) => ![...li.querySelectorAll("li")].some((inner) => inner.textContent?.includes(question.prompt)));
	if (!item) {
		throw new Error(`no list item for "${question.prompt}"`);
	}
	return item;
}

/**
 * An element's text with its text nodes joined by spaces, as a screen reader
 * reads separate elements, leaving out anything hidden from it.
 */
function textOf(element: Element): string {
	const parts: string[] = [];
	const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (node.parentElement && !isHidden(node.parentElement)) {
			parts.push(node.textContent ?? "");
		}
	}
	return parts.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Whether the words are shown in the element as text a sighted user can read
 * too: in an element that is not visually hidden (d-sr-only) or aria-hidden.
 */
function showsText(element: Element, words: RegExp): boolean {
	const holders = [element, ...element.querySelectorAll("*")].filter((candidate) => words.test(candidate.textContent ?? ""));
	const innermost = holders.filter((candidate) => ![...candidate.children].some((child) => words.test(child.textContent ?? "")));
	return innermost.some((candidate) => {
		for (let node: Element | null = candidate; node && node !== element.parentElement; node = node.parentElement) {
			if (node.classList.contains("d-sr-only") || node.getAttribute("aria-hidden") === "true") {
				return false;
			}
		}
		return true;
	});
}

const CLOSED = /\bClosed\b/;
const OPEN_NOW = /\bOpen now\b/;
const ANSWER_REVEALED = /\bAnswer revealed\b/;

function openButton(n: number): HTMLElement {
	return control(`Open question ${n}`);
}

function expectAlert(message: string) {
	const alerts = [...document.querySelectorAll("[role=alert]")].filter((element) => !isHidden(element));
	expect(alerts.some((alert) => alert.textContent?.includes(message)), `"${message}" is shown in an alert`).toBe(true);
}

/** Calls of a mocked axios method to one URL. */
function callsTo(method: "get" | "post" | "put", url: string) {
	return mockedAxios[method].mock.calls.filter(([calledUrl]) => calledUrl === url);
}

/** Focus is on something on the page, not dropped to the body. */
function expectFocusKept() {
	const active = document.activeElement;
	expect(active, "something has focus").not.toBeNull();
	expect(active, "focus is not dropped to the body").not.toBe(document.body);
	expect(active?.isConnected, "the focused element is still on the page").toBe(true);
}

const JSON_BODY = expect.objectContaining({ headers: expect.objectContaining({ "Content-Type": "application/json" }) });

describe("criterion 11: closing the open question", () => {
	test("\"Close question\" posts the on-screen question's id to close-question and does not clear the screen", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "open" }));
		expect(queryControl("Reveal answer"), "no reveal while open").toBeUndefined();
		expect(queryControl("Hide answer")).toBeUndefined();
		expect(queryControl("Clear question"), "no clear while open").toBeUndefined();

		await press("Close question");

		expect(mockedAxios.post).toHaveBeenCalledWith(CLOSE, { questionId: q1.id }, JSON_BODY);
		expect(callsTo("post", CLOSE)).toHaveLength(1);
		expect(callsTo("put", CURRENT), "closing never puts current-question").toHaveLength(0);
	});

	test("the closed question stays listed as on screen, saying \"Closed\" in text instead of \"Open now\"", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "open" }));
		expect(showsText(itemFor(q1), OPEN_NOW)).toBe(true);

		await press("Close question");

		expect(showsText(itemFor(q1), CLOSED), "question 1 says Closed in visible text").toBe(true);
		expect(textOf(itemFor(q1))).not.toMatch(OPEN_NOW);
		expect(textOf(itemFor(q1)), "not revealed yet").not.toMatch(ANSWER_REVEALED);
		for (const other of [q2, q3]) {
			expect(textOf(itemFor(other))).not.toMatch(CLOSED);
			expect(textOf(itemFor(other))).not.toMatch(OPEN_NOW);
		}
		expect(queryControl("Close question")).toBeUndefined();
		expect(queryControl("Reveal answer")).toBeDefined();
		expect(queryControl("Hide answer")).toBeUndefined();
		expect(queryControl("Clear question")).toBeDefined();
	});

	test("after closing, focus stays on the page", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "open" }));
		control("Close question").focus();

		await press("Close question");

		expect(callsTo("post", CLOSE)).toHaveLength(1);
		expectFocusKept();
	});

	test("a question that reveals on close shows \"Answer revealed\" and \"Hide answer\" straight after closing", async () => {
		await openPage(sessionOf({ currentQuestionId: q2.id, questionPhase: "open" }));

		await press("Close question");

		expect(showsText(itemFor(q2), CLOSED)).toBe(true);
		expect(showsText(itemFor(q2), ANSWER_REVEALED)).toBe(true);
		expect(queryControl("Hide answer")).toBeDefined();
		expect(queryControl("Reveal answer")).toBeUndefined();
	});

	test("Close question cannot be sent twice while the first is in flight", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "open" }));
		const pending = deferred();
		const serveClose = mockedAxios.post.getMockImplementation() as (url: string, body: unknown) => Promise<unknown>;
		mockedAxios.post.mockImplementationOnce(async (url: string, body: unknown) => {
			await pending.promise;
			return serveClose(url, body);
		});

		const button = control("Close question");
		button.click();
		await settle();
		button.click();
		await settle();
		expect(callsTo("post", CLOSE)).toHaveLength(1);

		pending.resolve(undefined);
		await settle();
		expect(showsText(itemFor(q1), CLOSED)).toBe(true);
	});

	test("a 409 (closed elsewhere meanwhile) shows the API's message in an alert and catches up with the session", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "open" }));
		const loads = callsTo("get", SESSION).length;
		// Another tab closed it and revealed the answer; this page has not heard yet.
		server = { ...server, questionPhase: "closed", answerRevealed: true, updatedAt: later(server.updatedAt) };

		await press("Close question");

		expectAlert(NO_OPEN_QUESTION);
		expect(callsTo("get", SESSION).length, "the session is fetched again").toBeGreaterThan(loads);
		expect(showsText(itemFor(q1), CLOSED)).toBe(true);
		expect(showsText(itemFor(q1), ANSWER_REVEALED)).toBe(true);
		expect(queryControl("Hide answer")).toBeDefined();
	});
});

describe("criterion 11: revealing and hiding the answer", () => {
	test("\"Reveal answer\" puts { questionId, revealed: true }; the item says \"Answer revealed\" and offers \"Hide answer\"", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "closed" }));
		expect(showsText(itemFor(q1), CLOSED)).toBe(true);
		expect(textOf(itemFor(q1))).not.toMatch(ANSWER_REVEALED);

		await press("Reveal answer");

		expect(mockedAxios.put).toHaveBeenCalledWith(REVEALED, { questionId: q1.id, revealed: true }, JSON_BODY);
		expect(showsText(itemFor(q1), ANSWER_REVEALED), "Answer revealed in visible text").toBe(true);
		expect(showsText(itemFor(q1), CLOSED), "still closed").toBe(true);
		expect(queryControl("Reveal answer")).toBeUndefined();
		expect(queryControl("Hide answer")).toBeDefined();
		expect(queryControl("Clear question")).toBeDefined();
		expectFocusKept();
	});

	test("\"Hide answer\" puts { questionId, revealed: false }; \"Answer revealed\" goes and \"Reveal answer\" is back", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "closed", answerRevealed: true }));
		expect(showsText(itemFor(q1), ANSWER_REVEALED)).toBe(true);

		await press("Hide answer");

		expect(mockedAxios.put).toHaveBeenCalledWith(REVEALED, { questionId: q1.id, revealed: false }, JSON_BODY);
		expect(textOf(itemFor(q1))).not.toMatch(ANSWER_REVEALED);
		expect(showsText(itemFor(q1), CLOSED)).toBe(true);
		expect(queryControl("Hide answer")).toBeUndefined();
		expect(queryControl("Reveal answer")).toBeDefined();
		expectFocusKept();
	});

	test("a closed, revealed question loads showing both, with Hide answer", async () => {
		await openPage(sessionOf({ currentQuestionId: q3.id, questionPhase: "closed", answerRevealed: true }));

		expect(showsText(itemFor(q3), CLOSED)).toBe(true);
		expect(showsText(itemFor(q3), ANSWER_REVEALED)).toBe(true);
		expect(queryControl("Hide answer")).toBeDefined();
		expect(queryControl("Close question")).toBeUndefined();
	});

	test("Reveal answer cannot be sent twice while the first is in flight", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "closed" }));
		const pending = deferred();
		const servePut = mockedAxios.put.getMockImplementation() as (url: string, body: unknown) => Promise<unknown>;
		mockedAxios.put.mockImplementationOnce(async (url: string, body: Record<string, unknown>) => {
			await pending.promise;
			return servePut(url, body);
		});

		const button = control("Reveal answer");
		button.click();
		await settle();
		button.click();
		await settle();
		expect(callsTo("put", REVEALED)).toHaveLength(1);

		pending.resolve(undefined);
		await settle();
		expect(showsText(itemFor(q1), ANSWER_REVEALED)).toBe(true);
	});

	test("a 409 (the question was reopened or cleared elsewhere) shows the API's message in an alert and catches up", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "closed" }));
		// Another tab reopened it; this page has not heard yet.
		server = { ...server, questionPhase: "open", answerRevealed: false, updatedAt: later(server.updatedAt) };

		await press("Reveal answer");

		expectAlert(NOT_CLOSED);
		expect(showsText(itemFor(q1), OPEN_NOW)).toBe(true);
		expect(queryControl("Close question")).toBeDefined();
		expect(queryControl("Reveal answer")).toBeUndefined();
	});
});

describe("criterion 11: reopening and clearing a closed question", () => {
	test("the closed question's own Open button reopens it: current-question with its id, and it is open again", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "closed", answerRevealed: true }));

		openButton(1).click();
		await settle();

		expect(mockedAxios.put).toHaveBeenCalledWith(CURRENT, { questionId: q1.id }, JSON_BODY);
		expect(showsText(itemFor(q1), OPEN_NOW)).toBe(true);
		expect(textOf(itemFor(q1))).not.toMatch(CLOSED);
		expect(textOf(itemFor(q1))).not.toMatch(ANSWER_REVEALED);
		expect(queryControl("Close question")).toBeDefined();
		for (const name of ["Reveal answer", "Hide answer", "Clear question"]) {
			expect(queryControl(name), `no ${name} while open`).toBeUndefined();
		}
	});

	test("while closed, another question can be opened in its place", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "closed" }));
		expect(showsText(itemFor(q1), CLOSED)).toBe(true);

		openButton(3).click();
		await settle();

		expect(mockedAxios.put).toHaveBeenCalledWith(CURRENT, { questionId: q3.id }, JSON_BODY);
		expect(showsText(itemFor(q3), OPEN_NOW)).toBe(true);
		expect(textOf(itemFor(q1))).not.toMatch(CLOSED);
	});

	test("\"Clear question\" puts { questionId: null }: nothing is on screen and every question can be opened", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "closed", answerRevealed: true }));

		await press("Clear question");

		expect(mockedAxios.put).toHaveBeenCalledWith(CURRENT, { questionId: null }, JSON_BODY);
		for (const question of questions) {
			expect(textOf(itemFor(question))).not.toMatch(CLOSED);
			expect(textOf(itemFor(question))).not.toMatch(OPEN_NOW);
			expect(textOf(itemFor(question))).not.toMatch(ANSWER_REVEALED);
		}
		for (const name of ["Close question", "Reveal answer", "Hide answer", "Clear question"]) {
			expect(queryControl(name), `no ${name} with nothing on screen`).toBeUndefined();
		}
		for (const n of [1, 2, 3]) {
			expect(openButton(n)).toBeDefined();
		}
		expectFocusKept();
	});

	test("an ended session shows none of the controls", async () => {
		await openPage(sessionOf({ status: "ended", endedAt: "2026-11-17T11:00:00.000Z", updatedAt: "2026-11-17T11:00:00.000Z" }));

		for (const name of ["Close question", "Reveal answer", "Hide answer", "Clear question"]) {
			expect(queryControl(name)).toBeUndefined();
		}
	});
});

describe("criterion 11: changes made elsewhere", () => {
	function push(overrides: { currentQuestionId: string | null, questionPhase: Phase, answerRevealed: boolean, updatedAt: string, status?: "live" | "ended" }) {
		lastWatch().handlers.onState({ sessionId: SESSION_ID, status: "live", resultsShown: false, qa: { open: false, slot: false, perMinute: 5 }, ...overrides });
	}

	test("a close and a reveal pushed from another tab show without reloading, and a hide takes the reveal away", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "open" }));
		const loads = callsTo("get", SESSION).length;

		push({ currentQuestionId: q1.id, questionPhase: "closed", answerRevealed: false, updatedAt: "2026-11-17T10:01:00.000Z" });
		await settle();
		expect(showsText(itemFor(q1), CLOSED)).toBe(true);
		expect(queryControl("Close question")).toBeUndefined();
		expect(queryControl("Reveal answer")).toBeDefined();
		expect(queryControl("Clear question")).toBeDefined();

		push({ currentQuestionId: q1.id, questionPhase: "closed", answerRevealed: true, updatedAt: "2026-11-17T10:02:00.000Z" });
		await settle();
		expect(showsText(itemFor(q1), ANSWER_REVEALED)).toBe(true);
		expect(queryControl("Hide answer")).toBeDefined();

		push({ currentQuestionId: q1.id, questionPhase: "closed", answerRevealed: false, updatedAt: "2026-11-17T10:03:00.000Z" });
		await settle();
		expect(textOf(itemFor(q1))).not.toMatch(ANSWER_REVEALED);
		expect(queryControl("Reveal answer")).toBeDefined();
		expect(callsTo("get", SESSION).length, "nothing was reloaded").toBe(loads);
	});

	test("an older state arriving late does not undo a newer close or reveal", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "open" }));

		push({ currentQuestionId: q1.id, questionPhase: "closed", answerRevealed: true, updatedAt: "2026-11-17T10:02:00.000Z" });
		await settle();
		push({ currentQuestionId: q1.id, questionPhase: "closed", answerRevealed: false, updatedAt: "2026-11-17T10:01:30.000Z" });
		push({ currentQuestionId: q1.id, questionPhase: "open", answerRevealed: false, updatedAt: "2026-11-17T10:01:00.000Z" });
		await settle();

		expect(showsText(itemFor(q1), CLOSED)).toBe(true);
		expect(showsText(itemFor(q1), ANSWER_REVEALED)).toBe(true);
		expect(queryControl("Hide answer")).toBeDefined();
	});

	test("a reopen pushed from another tab makes the closed question open again", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "closed", answerRevealed: true }));
		expect(showsText(itemFor(q1), CLOSED)).toBe(true);
		expect(showsText(itemFor(q1), ANSWER_REVEALED)).toBe(true);

		push({ currentQuestionId: q1.id, questionPhase: "open", answerRevealed: false, updatedAt: "2026-11-17T10:01:00.000Z" });
		await settle();

		expect(showsText(itemFor(q1), OPEN_NOW)).toBe(true);
		expect(textOf(itemFor(q1))).not.toMatch(CLOSED);
		expect(queryControl("Close question")).toBeDefined();
		expect(queryControl("Hide answer")).toBeUndefined();
	});

	test("after a reconnect the refetched session shows a close and reveal made while disconnected", async () => {
		await openPage(sessionOf({ currentQuestionId: q1.id, questionPhase: "open" }));
		const { handlers } = lastWatch();
		handlers.onConnectionChange(true);
		handlers.onConnectionChange(false);
		await settle();

		server = { ...server, questionPhase: "closed", answerRevealed: true, updatedAt: "2026-11-17T10:05:00.000Z" };
		handlers.onConnectionChange(true);
		handlers.onReconnect();
		await settle();

		expect(showsText(itemFor(q1), CLOSED)).toBe(true);
		expect(showsText(itemFor(q1), ANSWER_REVEALED)).toBe(true);
		expect(queryControl("Hide answer")).toBeDefined();
	});
});
