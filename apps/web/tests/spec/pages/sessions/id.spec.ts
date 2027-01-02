import { QA_TYPE } from "@engageed/plugin-qa/descriptor";
import type { VueWrapper } from "@vue/test-utils";
import type { SessionState } from "@engageed/shared";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SessionWatchHandlers } from "../../../../src/realtime/sessionSocket";
import { resetAuth, setUser } from "../../../../src/stores/auth";
import { accessibleName, byId, click, mcqQuestion, type MockedAxios, mountRoute, openDialog, router, settle, stubVisualViewport, uuid, week3 } from "../../../questions";
import { deferred, httpError, instructor, networkError } from "../../../utils";

// Component tests for the session page beyond the acceptance spec: focus,
// loading and error states, and how live updates are merged. The Socket.IO
// module is replaced by a fake that hands the page's handlers to the test.

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const live = vi.hoisted(() => ({
	watches: [] as { sessionId: string, handlers: SessionWatchHandlers, stop: ReturnType<typeof vi.fn> }[],
}));

vi.mock("../../../../src/realtime/sessionSocket", () => ({
	watchSession: (sessionId: string, handlers: SessionWatchHandlers) => {
		const stop = vi.fn();
		live.watches.push({ sessionId, handlers, stop });
		return stop;
	},
}));

const qr = vi.hoisted(() => ({ calls: [] as unknown[][] }));

vi.mock("qrcode", () => ({
	default: {
		toString: async (...args: unknown[]) => {
			qr.calls.push(args);
			return "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>";
		},
	},
}));

const mockedAxios = axios as unknown as MockedAxios;

const SESSION_ID = uuid(900);
const OTHER_SESSION_ID = uuid(901);
const PAGE = `/sessions/${SESSION_ID}`;
const q1 = mcqQuestion(1, { prompt: "What is 2 + 2?" });
const q2 = mcqQuestion(2, { prompt: "Which are prime?" });

function sessionOf(overrides: Record<string, unknown> = {}) {
	return {
		id: SESSION_ID,
		collectionId: week3.id,
		collectionTitle: week3.title,
		joinCode: "K7PX3M",
		status: "live",
		currentQuestionId: null,
		questionPhase: (overrides.currentQuestionId ?? null) === null ? null : "open",
		answerRevealed: false,
		resultsShown: false,
		startedAt: "2026-11-17T10:00:00.000Z",
		endedAt: null,
		updatedAt: "2026-11-17T10:00:00.000Z",
		qa: { enabled: false, perMinute: 5 },
		...overrides,
	};
}

type Reply = () => Promise<unknown>;
let sessionReply: Reply;
let questionsReply: Reply;
/** `GET /api/sessions/:sessionId/presenters`: how many projectors are paired (F19). */
let presentersReply: Reply;
/** The session's audience questions (F18): none, unless a test says otherwise. */
let qaReply: Reply;

function serve() {
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === `/api/sessions/${SESSION_ID}`) {
			return sessionReply();
		}
		if (url === `/api/sessions/${OTHER_SESSION_ID}`) {
			return { status: 200, data: { session: sessionOf({ id: OTHER_SESSION_ID, collectionTitle: "Other" }) } };
		}
		if (url === `/api/collections/${week3.id}/questions`) {
			return questionsReply();
		}
		if (url === `/api/sessions/${SESSION_ID}/presenters`) {
			return presentersReply();
		}
		if (url === `/api/sessions/${SESSION_ID}/qa`) {
			return qaReply();
		}
		throw httpError(404, { error: "Not found." }, url);
	});
}

let wrapper: VueWrapper | undefined;

async function openPage(path = PAGE) {
	wrapper = await mountRoute(path);
	return wrapper;
}

function activeId(): string {
	return (document.activeElement as HTMLElement | null)?.id ?? "";
}

function text(): string {
	return document.body.textContent?.replace(/\s+/g, " ") ?? "";
}

const lastWatch = () => live.watches.at(-1)!;

/** The one button with this accessible name. */
function buttonNamed(name: string): HTMLElement {
	const found = [...document.querySelectorAll<HTMLElement>("button")].filter((button) => accessibleName(button) === name);
	if (found.length !== 1) {
		throw new Error(`expected one button named "${name}", found ${found.length}`);
	}
	return found[0];
}

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
	live.watches.length = 0;
	sessionReply = async () => ({ status: 200, data: { session: sessionOf() } });
	questionsReply = async () => ({ status: 200, data: { questions: [q1, q2] } });
	presentersReply = async () => ({ status: 200, data: { count: 0 } });
	qaReply = async () => ({ status: 200, data: { questions: [] } });
	serve();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("session page: states", () => {
	test("announces loading while the session is in flight", async () => {
		const pending = deferred();
		sessionReply = () => pending.promise;
		await openPage();

		expect(byId("session-loading").getAttribute("role")).toBe("status");
		expect(byId("session-title").textContent).toContain("Loading the session");

		pending.resolve({ status: 200, data: { session: sessionOf() } });
		await settle();
		expect(document.getElementById("session-loading")).toBeNull();
		expect(byId("session-title").textContent?.trim()).toBe(week3.title);
	});

	test("titles the document after the collection", async () => {
		await openPage();

		expect(document.title).toBe(`Session: ${week3.title} – EngageEd`);
	});

	test("a failed load shows the server's message, and Try again reloads", async () => {
		sessionReply = () => Promise.reject(httpError(503, { error: "The service is temporarily unavailable." }));
		await openPage();
		expect(text()).toContain("The service is temporarily unavailable.");
		expect(live.watches).toHaveLength(0);

		sessionReply = async () => ({ status: 200, data: { session: sessionOf() } });
		await click("session-retry");
		expect(byId("join-code").textContent).toBe("K7PX3M");
	});

	test("questions that fail to load say so with Try again, and End session still works", async () => {
		questionsReply = () => Promise.reject(networkError());
		await openPage();
		expect(byId("session-questions-error").textContent).toContain("Cannot connect to server");
		expect(byId("end-session")).toBeTruthy();

		questionsReply = async () => ({ status: 200, data: { questions: [q1] } });
		await click("session-questions-retry");
		expect(byId(`open-question-${q1.id}`)).toBeTruthy();
	});

	test("the back link goes to the session's collection", async () => {
		await openPage();

		expect(byId("back-link").getAttribute("href")).toBe(`/collections/${week3.id}`);
	});

	test("an ended session does not open a live connection or show the join code", async () => {
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ status: "ended", endedAt: "2026-11-17T11:00:00.000Z", updatedAt: "2026-11-17T11:00:00.000Z" }) } });
		await openPage();

		expect(live.watches).toHaveLength(0);
		expect(document.getElementById("join-code")).toBeNull();
		expect(byId("session-status").textContent).toContain("Ended");
	});
});

describe("session page: join link and QR code", () => {
	test("while live, shows a QR code of the absolute join link as an SVG image, and the link as text", async () => {
		qr.calls.length = 0;
		await openPage();

		const url = `${window.location.origin}/join/K7PX3M`;
		expect(qr.calls.at(-1)).toEqual([url, expect.objectContaining({ type: "svg", margin: 4 })]);
		const image = byId("join-qr") as HTMLImageElement;
		expect(image.alt).toBe("QR code for the join link");
		expect(image.getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
		expect(byId("join-url").textContent?.trim()).toBe(url);
	});

	test("once the session ends, the QR code and the link go", async () => {
		await openPage();
		lastWatch().handlers.onState({
			sessionId: SESSION_ID,
			status: "ended",
			currentQuestionId: null,
			questionPhase: null,
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:02:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();

		expect(document.getElementById("join-qr")).toBeNull();
		expect(document.getElementById("join-url")).toBeNull();
	});
});

describe("session page: focus", () => {
	test("Open moves focus to Close question, and Clear question back to that question's Open", async () => {
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session: sessionOf({ currentQuestionId: q2.id, updatedAt: "2026-11-17T10:01:00.000Z" }) } });
		await openPage();

		await click(`open-question-${q2.id}`);
		expect(activeId()).toBe("close-question");

		// Closing keeps the question on screen (ADR-011); clearing takes it off, as closing used to.
		mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { session: sessionOf({ currentQuestionId: q2.id, questionPhase: "closed", updatedAt: "2026-11-17T10:02:00.000Z" }) } });
		await click("close-question");
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session: sessionOf({ updatedAt: "2026-11-17T10:03:00.000Z" }) } });
		await click(buttonNamed("Clear question"));
		expect(activeId()).toBe(`open-question-${q2.id}`);
	});

	test("controls are disabled while a change is in flight", async () => {
		const pending = deferred();
		mockedAxios.put.mockImplementationOnce(() => pending.promise);
		await openPage();

		await click(`open-question-${q1.id}`);
		expect(byId<HTMLButtonElement>(`open-question-${q2.id}`).disabled).toBe(true);
		expect(byId<HTMLButtonElement>("end-session").disabled).toBe(true);

		pending.resolve({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id, updatedAt: "2026-11-17T10:01:00.000Z" }) } });
		await settle();
		expect(byId<HTMLButtonElement>(`open-question-${q2.id}`).disabled).toBe(false);
	});

	test("cancelling the end dialog returns focus to End session", async () => {
		await openPage();

		await click("end-session");
		expect(openDialog("end-session-heading")).not.toBeNull();
		expect(activeId()).toBe("end-session-cancel");
		await click("end-session-cancel");

		expect(openDialog("end-session-heading")).toBeNull();
		expect(activeId()).toBe("end-session");
	});

	test("after ending, focus goes to the heading and the ending is announced", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { session: sessionOf({ status: "ended", endedAt: "2026-11-17T11:00:00.000Z", updatedAt: "2026-11-17T11:00:00.000Z" }) } });
		await openPage();

		await click("end-session");
		await click("end-session-confirm");

		expect(activeId()).toBe("session-title");
		expect(byId("session-ended").closest("[role=status]")).not.toBeNull();
		expect(lastWatch().stop).toHaveBeenCalled();
	});

	test("a failed end keeps the controls and shows the message", async () => {
		mockedAxios.post.mockRejectedValueOnce(httpError(503, { error: "The service is temporarily unavailable." }));
		await openPage();

		await click("end-session");
		await click("end-session-confirm");

		expect(byId("session-action-error").textContent).toContain("The service is temporarily unavailable.");
		expect(activeId()).toBe("end-session");
	});

	test("when a change from elsewhere removes the focused control, focus goes to the Questions heading", async () => {
		await openPage();
		byId(`open-question-${q1.id}`).focus();

		lastWatch().handlers.onState({
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: q1.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:01:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();

		expect(activeId()).toBe("session-questions-heading");
	});
});

describe("session page: live updates", () => {
	test("watches its own session once loaded, and stops watching when it leaves", async () => {
		await openPage();
		expect(live.watches).toHaveLength(1);
		expect(lastWatch().sessionId).toBe(SESSION_ID);

		wrapper?.unmount();
		wrapper = undefined;
		expect(lastWatch().stop).toHaveBeenCalled();
	});

	test("going to another session stops watching the first", async () => {
		await openPage();
		const first = lastWatch();

		await router.push(`/sessions/${OTHER_SESSION_ID}`);
		await settle();

		expect(first.stop).toHaveBeenCalled();
		expect(lastWatch().sessionId).toBe(OTHER_SESSION_ID);
	});

	test("a state for another session is ignored, and a late live state never undoes the end", async () => {
		await openPage();
		const { handlers } = lastWatch();

		handlers.onState({
			sessionId: OTHER_SESSION_ID,
			status: "live",
			currentQuestionId: q1.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:01:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();
		expect(text()).not.toContain("Open now");

		handlers.onState({
			sessionId: SESSION_ID,
			status: "ended",
			currentQuestionId: null,
			questionPhase: null,
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:02:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		handlers.onState({
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: q1.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:03:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();
		expect(text()).toContain("This session has ended.");
		expect(document.getElementById("end-session")).toBeNull();
	});

	test("a first connection that fails says so too, and the message goes once connected", async () => {
		await openPage();
		const { handlers } = lastWatch();
		expect(document.getElementById("connection-lost")).toBeNull();

		handlers.onConnectionChange(false);
		await settle();
		const status = byId("connection-lost");
		expect(status.closest("[role=status]")).not.toBeNull();
		expect(status.textContent).toMatch(/not connected/i);
		expect(status.textContent).toMatch(/trying again/i);

		handlers.onConnectionChange(true);
		await settle();
		expect(document.getElementById("connection-lost")).toBeNull();
	});

	test("the connection-lost message appears when a connection drops, and goes on reconnect", async () => {
		await openPage();
		const { handlers } = lastWatch();

		handlers.onConnectionChange(true);
		handlers.onConnectionChange(false);
		await settle();
		expect(byId("connection-lost").closest("[role=status]")).not.toBeNull();

		handlers.onConnectionChange(true);
		await settle();
		expect(document.getElementById("connection-lost")).toBeNull();
	});

	test("a refetch after reconnecting does not overwrite a state pushed while it was in flight", async () => {
		await openPage();
		const { handlers } = lastWatch();
		const pending = deferred();
		sessionReply = () => pending.promise;

		handlers.onReconnect();
		handlers.onState({
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: q2.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:05:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		pending.resolve({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id, collectionTitle: "Renamed", updatedAt: "2026-11-17T10:04:00.000Z" }) } });
		await settle();

		expect(byId("close-question").closest("li")?.textContent).toContain(q2.prompt);
		expect(byId("session-title").textContent?.trim()).toBe("Renamed");
	});

	test("states delivered out of order: an older one is dropped", async () => {
		await openPage();
		const { handlers } = lastWatch();

		handlers.onState({
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: q2.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:05:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		handlers.onState({
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: q1.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:04:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();

		expect(byId("close-question").closest("li")?.textContent).toContain(q2.prompt);
	});

	test("a state older than the loaded session is dropped", async () => {
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ currentQuestionId: q2.id, updatedAt: "2026-11-17T10:05:00.000Z" }) } });
		await openPage();

		lastWatch().handlers.onState({
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: q1.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:04:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();

		expect(byId("close-question").closest("li")?.textContent).toContain(q2.prompt);
	});

	test("a response older than a state pushed while it was in flight does not overwrite it", async () => {
		const pending = deferred();
		mockedAxios.put.mockImplementationOnce(() => pending.promise);
		await openPage();

		await click(`open-question-${q1.id}`);
		lastWatch().handlers.onState({
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: q2.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:05:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		pending.resolve({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id, updatedAt: "2026-11-17T10:04:00.000Z" }) } });
		await settle();

		expect(byId("close-question").closest("li")?.textContent).toContain(q2.prompt);
	});

	test("a refetch newer than a state pushed while it was in flight wins", async () => {
		await openPage();
		const { handlers } = lastWatch();
		const pending = deferred();
		sessionReply = () => pending.promise;

		handlers.onReconnect();
		handlers.onState({
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: q2.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:05:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		pending.resolve({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id, updatedAt: "2026-11-17T10:06:00.000Z" }) } });
		await settle();

		expect(byId("close-question").closest("li")?.textContent).toContain(q1.prompt);
	});

	test("live updates that stop are shown in an alert, and the status says stopped, not reconnecting", async () => {
		await openPage();
		const { handlers } = lastWatch();
		handlers.onConnectionChange(true);
		handlers.onConnectionChange(false);
		await settle();
		expect(byId("session-announcements").textContent).toContain("Reconnecting");

		handlers.onStopped({ reason: "error", message: "Session not found." });
		await settle();

		const alert = byId("live-updates-stopped");
		expect(alert.textContent).toContain("Session not found.");
		expect(alert.textContent).toContain("Live updates have stopped.");
		expect(alert.getAttribute("role")).toBe("alert");
		const status = byId("session-announcements").textContent ?? "";
		expect(status).not.toMatch(/reconnecting|connection lost/i);
		expect(status).toContain("Live updates have stopped.");
	});

	test("signed out elsewhere: the alert says so and links to signing in again, back to this page", async () => {
		await openPage();

		lastWatch().handlers.onStopped({ reason: "signed-out" });
		await settle();

		const alert = byId("live-updates-stopped");
		expect(alert.textContent).toMatch(/signed out/i);
		const link = [...alert.querySelectorAll("a")].find((a) => /sign in again/i.test(a.textContent ?? ""));
		expect(link?.getAttribute("href")).toBe(`/api/auth/login?returnTo=${encodeURIComponent(PAGE)}`);
		expect(byId("session-announcements").textContent).not.toMatch(/reconnecting/i);
	});

	test("the stopped alert stays when a later action clears its own error", async () => {
		mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id, updatedAt: "2026-11-17T10:01:00.000Z" }) } });
		await openPage();
		lastWatch().handlers.onStopped({ reason: "signed-out" });
		await settle();

		await click(`open-question-${q1.id}`);

		expect(byId("live-updates-stopped")).toBeTruthy();
	});

	test("a 409 on opening refetches, so an end made elsewhere removes the controls", async () => {
		mockedAxios.put.mockRejectedValueOnce(httpError(409, { error: "This session has ended." }));
		await openPage();
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ status: "ended", endedAt: "2026-11-17T11:00:00.000Z", updatedAt: "2026-11-17T11:00:00.000Z" }) } });

		await click(`open-question-${q1.id}`);

		expect(byId("session-action-error").textContent).toContain("This session has ended.");
		expect(document.getElementById("end-session")).toBeNull();
	});

	test("a 409 on revealing (another question opened elsewhere) refetches, so the page shows what is on screen now", async () => {
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id, questionPhase: "closed" }) } });
		mockedAxios.put.mockRejectedValueOnce(httpError(409, { error: "The answer can only be revealed or hidden while the question is closed." }));
		await openPage();
		const sessionLoads = () => mockedAxios.get.mock.calls.filter(([url]) => url === `/api/sessions/${SESSION_ID}`).length;
		const loadsBefore = sessionLoads();
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ currentQuestionId: q2.id, questionPhase: "open", updatedAt: "2026-11-17T10:05:00.000Z" }) } });

		await click("reveal-answer");

		expect(mockedAxios.put).toHaveBeenLastCalledWith(`/api/sessions/${SESSION_ID}/answer-revealed`, { questionId: q1.id, revealed: true }, expect.anything());
		expect(byId("session-action-error").textContent).toContain("The answer can only be revealed or hidden while the question is closed.");
		expect(sessionLoads()).toBe(loadsBefore + 1);
		expect(document.getElementById("reveal-answer")).toBeNull();
		expect(byId("close-question").closest("li")?.textContent).toContain(q2.prompt);
	});
});

describe("session page: results drawn against the version the session showed", () => {
	const RESULTS = `/api/sessions/${SESSION_ID}/questions/${q1.id}/results`;
	const jupiter = { id: uuid(3001), text: "Jupiter", correct: true };
	const mars = { id: uuid(3002), text: "Mars", correct: false };
	const saturn = { id: uuid(3003), text: "Saturn", correct: false };
	const head = { ...q1, prompt: "Which planet is largest of all?", content: { allowMultiple: false, options: [jupiter, saturn] } };
	const shown = { ...q1, prompt: "Which planet is largest?", content: { allowMultiple: false, options: [jupiter, mars] } };

	function resultsOf(version: number, counts: { optionId: string, count: number }[]) {
		return {
			sessionId: SESSION_ID,
			questionId: q1.id,
			type: "io.github.m-messer.engageed.mcq" as const,
			version,
			responseCount: counts.reduce((sum, option) => sum + option.count, 0),
			options: counts,
		};
	}

	function serveResults(reply: () => Promise<unknown>) {
		const others = mockedAxios.get.getMockImplementation() as (url: string, ...rest: unknown[]) => Promise<unknown>;
		mockedAxios.get.mockImplementation(async (url: string, ...rest: unknown[]) => (url === RESULTS ? reply() : others(url, ...rest)));
	}

	test("an edited question's results show the prompt and options the session showed, with the removed option's count", async () => {
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id }) } });
		questionsReply = async () => ({ status: 200, data: { questions: [head, q2] } });
		serveResults(async () => ({ status: 200, data: { results: resultsOf(4, [{ optionId: jupiter.id, count: 0 }, { optionId: mars.id, count: 1 }]), question: shown } }));
		await openPage();

		const region = byId("question-results");
		const shownText = region.textContent?.replace(/\s+/g, " ") ?? "";
		expect(shownText).toContain("Which planet is largest?");
		expect(shownText).not.toContain("largest of all");
		expect(shownText).toContain("Mars");
		expect(shownText).not.toContain("Saturn");
		expect(byId("question-results-option-1").textContent).toContain("Mars");
		expect(byId("question-results-option-1-count").textContent).toContain("1 (100%)");
	});

	test("a later push changes the counts and keeps the question the results reply came with", async () => {
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id }) } });
		questionsReply = async () => ({ status: 200, data: { questions: [head, q2] } });
		serveResults(async () => ({ status: 200, data: { results: resultsOf(4, [{ optionId: jupiter.id, count: 0 }, { optionId: mars.id, count: 1 }]), question: shown } }));
		await openPage();

		lastWatch().handlers.onResults!(resultsOf(5, [{ optionId: jupiter.id, count: 1 }, { optionId: mars.id, count: 1 }]));
		await settle();

		const shownText = byId("question-results").textContent?.replace(/\s+/g, " ") ?? "";
		expect(shownText).toContain("Which planet is largest?");
		expect(shownText).not.toContain("Saturn");
		expect(byId("question-results-option-0-count").textContent).toContain("1 (50%)");
		expect(byId("question-results-option-1-count").textContent).toContain("1 (50%)");
	});
});

describe("session page: pins", () => {
	const PINS = `/api/sessions/${SESSION_ID}/pins`;
	const pinsRequests = () => mockedAxios.get.mock.calls.filter(([url]) => url === PINS).length;

	test("are fetched again only when the open question changes, not on every newer state", async () => {
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id }) } });
		await openPage();
		const { handlers } = lastWatch();
		const afterLoad = pinsRequests();
		expect(afterLoad).toBe(1);

		handlers.onState({
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: q1.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:01:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();
		handlers.onState({
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: q1.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:02:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();
		expect(pinsRequests()).toBe(afterLoad);

		handlers.onState({
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: q2.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:03:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();
		expect(pinsRequests()).toBe(afterLoad + 1);
	});
});

describe("session page: results of a closed question", () => {
	const RESULTS = `/api/sessions/${SESSION_ID}/questions/${q1.id}/results`;

	test("say \"Closed\" while the closed question stays on screen, and \"Open now\" again once it reopens", async () => {
		const others = mockedAxios.get.getMockImplementation() as (url: string, ...rest: unknown[]) => Promise<unknown>;
		mockedAxios.get.mockImplementation(async (url: string, ...rest: unknown[]) => (url === RESULTS
			? { status: 200, data: { results: { sessionId: SESSION_ID, questionId: q1.id, type: "io.github.m-messer.engageed.mcq", version: 1, responseCount: 0, options: q1.content.options.map((option) => ({ optionId: option.id, count: 0 })) }, question: q1 } }
			: others(url, ...rest)));
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id, questionPhase: "closed" }) } });
		await openPage();

		const resultsText = () => byId("question-results").textContent?.replace(/\s+/g, " ") ?? "";
		expect(resultsText()).toContain("Closed");
		expect(resultsText()).not.toContain("Open now");

		lastWatch().handlers.onState({ sessionId: SESSION_ID, status: "live", currentQuestionId: q1.id, questionPhase: "open", answerRevealed: false, resultsShown: false, updatedAt: "2026-11-17T10:01:00.000Z", qa: { open: false, slot: false, perMinute: 5 } });
		await settle();
		expect(resultsText()).toContain("Open now");
	});
});

describe("session page: phase changes are announced", () => {
	const announcement = () => byId("session-announcements").textContent?.replace(/\s+/g, " ").trim() ?? "";

	function push(overrides: Record<string, unknown>, updatedAt: string) {
		lastWatch().handlers.onState({ sessionId: SESSION_ID, status: "live", currentQuestionId: null, questionPhase: null, answerRevealed: false, resultsShown: false, updatedAt, qa: { open: false, slot: false, perMinute: 5 }, ...overrides });
	}

	test("nothing is announced on load", async () => {
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ currentQuestionId: q2.id, questionPhase: "closed", answerRevealed: true }) } });
		await openPage();

		expect(announcement()).toBe("");
	});

	test("pushed states announce opening, closing, revealing, hiding and clearing politely, naming the question by number", async () => {
		await openPage();
		const region = byId("session-announcements");
		expect(region.getAttribute("role")).toBe("status");
		expect(region.getAttribute("aria-live")).toBe("polite");

		push({ currentQuestionId: q2.id, questionPhase: "open" }, "2026-11-17T10:01:00.000Z");
		await settle();
		expect(announcement()).toBe("Question 2 open.");

		push({ currentQuestionId: q2.id, questionPhase: "closed" }, "2026-11-17T10:02:00.000Z");
		await settle();
		expect(announcement()).toBe("Question 2 closed.");

		push({ currentQuestionId: q2.id, questionPhase: "closed", answerRevealed: true }, "2026-11-17T10:03:00.000Z");
		await settle();
		expect(announcement()).toBe("Answer revealed.");

		push({ currentQuestionId: q2.id, questionPhase: "closed", answerRevealed: false }, "2026-11-17T10:04:00.000Z");
		await settle();
		expect(announcement()).toBe("Answer hidden.");

		push({}, "2026-11-17T10:05:00.000Z");
		await settle();
		expect(announcement()).toBe("Question 2 cleared.");
	});

	test("closing a question that reveals on close announces both", async () => {
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id, questionPhase: "open" }) } });
		await openPage();

		push({ currentQuestionId: q1.id, questionPhase: "closed", answerRevealed: true }, "2026-11-17T10:01:00.000Z");
		await settle();
		expect(announcement()).toBe("Question 1 closed. Answer revealed.");
	});

	test("the instructor's own close is announced too", async () => {
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id, questionPhase: "open" }) } });
		mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id, questionPhase: "closed", updatedAt: "2026-11-17T10:01:00.000Z" }) } });
		await openPage();

		await click("close-question");

		expect(mockedAxios.post).toHaveBeenLastCalledWith(`/api/sessions/${SESSION_ID}/close-question`, { questionId: q1.id }, expect.anything());
		expect(announcement()).toBe("Question 1 closed.");
	});
});

describe("session page: the review of an ended session (F17, criterion 7)", () => {
	const reviewLink = () => document.querySelector<HTMLAnchorElement>(`a[href="/sessions/${SESSION_ID}/review"]`);

	test("an ended session links to its review, with a name of its own", async () => {
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ status: "ended", endedAt: "2026-11-17T11:00:00.000Z", updatedAt: "2026-11-17T11:00:00.000Z" }) } });
		await openPage();

		expect(reviewLink()).not.toBeNull();
		expect(accessibleName(reviewLink()!)).not.toBe("");
	});

	test("a live session has no link to a review", async () => {
		await openPage();

		expect(reviewLink()).toBeNull();
	});

	test("a session that ends while the page is open gains the link", async () => {
		await openPage();
		lastWatch().handlers.onState({
			sessionId: SESSION_ID,
			status: "ended",
			currentQuestionId: null,
			questionPhase: null,
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:02:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();

		expect(reviewLink()).not.toBeNull();
	});
});

describe("session page: the projector's controls (F19, criteria 1 and 3)", () => {
	const PRESENTER_PATH = `/sessions/${SESSION_ID}/present`;
	const RESULTS_SHOWN = `/api/sessions/${SESSION_ID}/results-shown`;
	const SWITCH_NAME = "Show results on the projector";
	const NOT_ON_SCREEN = "That question is no longer on screen.";
	const jsonBody = expect.objectContaining({ headers: expect.objectContaining({ "Content-Type": "application/json" }) });

	/** The link or button named "Open presenter view", or null when there is none. */
	function presenterControl(): HTMLElement | null {
		const found = [...document.querySelectorAll<HTMLElement>("a, button")].filter((element) => accessibleName(element) === "Open presenter view");
		if (found.length > 1) {
			throw new Error(`expected at most one control named "Open presenter view", found ${found.length}`);
		}
		return found[0] ?? null;
	}

	/** The switch named "Show results on the projector", or null when there is none. */
	function resultsSwitch(): HTMLElement | null {
		const found = [...document.querySelectorAll<HTMLElement>("input[type=\"checkbox\"], [role=\"switch\"]")].filter((element) => accessibleName(element) === SWITCH_NAME);
		if (found.length > 1) {
			throw new Error(`expected at most one switch named "${SWITCH_NAME}", found ${found.length}`);
		}
		return found[0] ?? null;
	}

	/** The switch named "Show results on the projector"; fails the test when there is none. */
	function theSwitch(): HTMLElement {
		const control = resultsSwitch();
		if (!control) {
			throw new Error(`no switch named "${SWITCH_NAME}"`);
		}
		return control;
	}

	function isOn(control: HTMLElement): boolean {
		if (control instanceof HTMLInputElement) {
			return control.checked;
		}
		return control.getAttribute("aria-checked") === "true";
	}

	function isDisabled(control: HTMLElement): boolean {
		return (control as HTMLInputElement).disabled === true || control.getAttribute("aria-disabled") === "true";
	}

	function alertText(): string {
		return [...document.querySelectorAll("[role=\"alert\"]")].map((alert) => alert.textContent ?? "").join(" ");
	}

	function putsTo(url: string) {
		return mockedAxios.put.mock.calls.filter(([calledUrl]) => calledUrl === url);
	}

	function stateOf(overrides: Partial<SessionState>): SessionState {
		return {
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: q1.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:01:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
			...overrides,
		};
	}

	function withQuestionOnScreen(overrides: Record<string, unknown> = {}) {
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id, ...overrides }) } });
	}

	describe("Open presenter view", () => {
		test("while live, opens the session's presenter view in a window of its own", async () => {
			await openPage();

			const control = presenterControl();
			expect(control).not.toBeNull();
			if (control instanceof HTMLAnchorElement) {
				expect(new URL(control.href, window.location.origin).pathname).toBe(PRESENTER_PATH);
				expect(control.target).not.toBe("");
				expect(["_self", "_parent", "_top"]).not.toContain(control.target);
			} else {
				const open = vi.spyOn(window, "open").mockReturnValue(null);
				try {
					await click(control!);
					expect(open).toHaveBeenCalledTimes(1);
					const [url, target] = open.mock.calls[0];
					expect(new URL(String(url), window.location.origin).pathname).toBe(PRESENTER_PATH);
					expect(target).toBeTruthy();
					expect(["_self", "_parent", "_top"]).not.toContain(target);
				} finally {
					open.mockRestore();
				}
			}
		});

		test("an ended session offers no presenter view", async () => {
			sessionReply = async () => ({ status: 200, data: { session: sessionOf({ status: "ended", endedAt: "2026-11-17T11:00:00.000Z", updatedAt: "2026-11-17T11:00:00.000Z" }) } });
			await openPage();

			expect(presenterControl()).toBeNull();
		});

		test("a session that ends while the page is open loses it", async () => {
			await openPage();
			expect(presenterControl()).not.toBeNull();

			lastWatch().handlers.onState(stateOf({ status: "ended", currentQuestionId: null, questionPhase: null, updatedAt: "2026-11-17T10:02:00.000Z" }));
			await settle();

			expect(presenterControl()).toBeNull();
		});
	});

	describe("Show results on the projector", () => {
		test("with no question on screen there is no switch", async () => {
			await openPage();

			expect(resultsSwitch()).toBeNull();
		});

		test("an open question's controls have the switch, off while the session's results are hidden, and reachable by keyboard", async () => {
			withQuestionOnScreen();
			await openPage();

			const control = theSwitch();
			expect(isOn(control)).toBe(false);
			expect(isDisabled(control)).toBe(false);
			expect(control.tabIndex).toBeGreaterThanOrEqual(0);
			expect(control.closest("li")?.textContent).toContain(q1.prompt);
		});

		test("the switch is on when the session loads with results shown, and stays there once the question closes", async () => {
			withQuestionOnScreen({ questionPhase: "closed", resultsShown: true });
			await openPage();

			expect(isOn(theSwitch())).toBe(true);
		});

		test("turning it on puts the question on screen and true as JSON, and the switch follows the returned session", async () => {
			withQuestionOnScreen();
			mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id, resultsShown: true, updatedAt: "2026-11-17T10:01:00.000Z" }) } });
			await openPage();

			await click(theSwitch());

			expect(putsTo(RESULTS_SHOWN)).toEqual([[RESULTS_SHOWN, { questionId: q1.id, shown: true }, jsonBody]]);
			expect(isOn(theSwitch())).toBe(true);
		});

		test("turning it off puts false, while the question is closed too", async () => {
			withQuestionOnScreen({ questionPhase: "closed", resultsShown: true });
			mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id, questionPhase: "closed", resultsShown: false, updatedAt: "2026-11-17T10:01:00.000Z" }) } });
			await openPage();

			await click(theSwitch());

			expect(putsTo(RESULTS_SHOWN)).toEqual([[RESULTS_SHOWN, { questionId: q1.id, shown: false }, jsonBody]]);
			expect(isOn(theSwitch())).toBe(false);
		});

		test("the switch is disabled while its request is in flight, so a second press sends nothing", async () => {
			withQuestionOnScreen();
			const pending = deferred();
			mockedAxios.put.mockImplementationOnce(() => pending.promise);
			await openPage();

			await click(theSwitch());
			expect(isDisabled(theSwitch())).toBe(true);
			theSwitch().click();
			await settle();
			expect(putsTo(RESULTS_SHOWN)).toHaveLength(1);

			pending.resolve({ status: 200, data: { session: sessionOf({ currentQuestionId: q1.id, resultsShown: true, updatedAt: "2026-11-17T10:01:00.000Z" }) } });
			await settle();
			expect(isDisabled(theSwitch())).toBe(false);
			expect(isOn(theSwitch())).toBe(true);
		});

		test("a 409 for a question no longer on screen shows the API's sentence and puts the switch back", async () => {
			withQuestionOnScreen();
			mockedAxios.put.mockRejectedValueOnce(httpError(409, { error: NOT_ON_SCREEN }, RESULTS_SHOWN));
			await openPage();

			await click(theSwitch());

			expect(putsTo(RESULTS_SHOWN)).toHaveLength(1);
			expect(alertText()).toContain(NOT_ON_SCREEN);
			expect(isOn(theSwitch())).toBe(false);
			expect(isDisabled(theSwitch())).toBe(false);
		});

		test("any other failure also shows its message and puts the switch back", async () => {
			withQuestionOnScreen({ questionPhase: "closed", resultsShown: true });
			mockedAxios.put.mockRejectedValueOnce(httpError(503, { error: "The service is temporarily unavailable." }, RESULTS_SHOWN));
			await openPage();

			await click(theSwitch());

			expect(alertText()).toContain("The service is temporarily unavailable.");
			expect(isOn(theSwitch())).toBe(true);
		});

		test("a toggle from another tab shows in the switch", async () => {
			withQuestionOnScreen();
			await openPage();

			lastWatch().handlers.onState(stateOf({ resultsShown: true, updatedAt: "2026-11-17T10:01:00.000Z" }));
			await settle();
			expect(isOn(theSwitch())).toBe(true);

			lastWatch().handlers.onState(stateOf({ resultsShown: false, updatedAt: "2026-11-17T10:02:00.000Z" }));
			await settle();
			expect(isOn(theSwitch())).toBe(false);
		});

		test("another question opened elsewhere shows the switch off, in that question's controls", async () => {
			withQuestionOnScreen({ resultsShown: true });
			await openPage();
			expect(isOn(theSwitch())).toBe(true);

			lastWatch().handlers.onState(stateOf({ currentQuestionId: q2.id, resultsShown: false, updatedAt: "2026-11-17T10:02:00.000Z" }));
			await settle();

			const control = theSwitch();
			expect(control.closest("li")?.textContent).toContain(q2.prompt);
			expect(isOn(control)).toBe(false);
		});

		test("opening another question from this page shows the switch off", async () => {
			withQuestionOnScreen({ questionPhase: "closed", resultsShown: true });
			mockedAxios.put.mockResolvedValueOnce({ status: 200, data: { session: sessionOf({ currentQuestionId: q2.id, resultsShown: false, updatedAt: "2026-11-17T10:02:00.000Z" }) } });
			await openPage();
			expect(isOn(theSwitch())).toBe(true);

			await click(`open-question-${q2.id}`);

			const control = theSwitch();
			expect(control.closest("li")?.textContent).toContain(q2.prompt);
			expect(isOn(control)).toBe(false);
		});
	});
});

describe("session page: projectors on another device (F19, criteria 6 and 7)", () => {
	const CODES_URL = `/api/sessions/${SESSION_ID}/presenter-codes`;
	const PRESENTERS_URL = `/api/sessions/${SESSION_ID}/presenters`;
	const PAIR_NAME = "Present on another device";
	const NOW = Date.parse("2026-11-17T10:10:00.000Z");
	const jsonBody = expect.objectContaining({ headers: expect.objectContaining({ "Content-Type": "application/json" }) });

	/** A code's 201 body, expiring `seconds` after the test's clock. */
	function codeReply(code: string, seconds: number) {
		return { status: 201, data: { code, expiresAt: new Date(NOW + seconds * 1000).toISOString() } };
	}

	/** Answers the code requests in turn with these replies, or failures; any other POST is not expected. */
	function serveCodes(...replies: (() => Promise<unknown>)[]) {
		const waiting = [...replies];
		mockedAxios.post.mockImplementation(async (url: string) => {
			if (url === CODES_URL) {
				const next = waiting.shift();
				if (!next) {
					throw new Error("an unexpected code request");
				}
				return next();
			}
			throw httpError(404, { error: "Not found." }, url);
		});
	}

	const codeRequests = () => mockedAxios.post.mock.calls.filter(([url]) => url === CODES_URL);
	const countReads = () => mockedAxios.get.mock.calls.filter(([url]) => url === PRESENTERS_URL).length;
	const deletes = () => mockedAxios.delete.mock.calls.filter(([url]) => url === PRESENTERS_URL);

	/** The open dialog; fails the test unless exactly one is open. */
	function activeDialog(): HTMLElement {
		const open = [...document.querySelectorAll<HTMLElement>("[role=\"dialog\"]")].filter((dialog) => dialog.classList.contains("v-overlay--active"));
		if (open.length !== 1) {
			throw new Error(`expected one open dialog, found ${open.length}`);
		}
		return open[0];
	}

	function noDialogOpen(): boolean {
		return [...document.querySelectorAll<HTMLElement>("[role=\"dialog\"]")].every((dialog) => !dialog.classList.contains("v-overlay--active"));
	}

	/** The buttons or links on the page, or within `container`, whose accessible name starts with `prefix`. */
	function controlsStartingWith(prefix: string, container: ParentNode = document): HTMLElement[] {
		return [...container.querySelectorAll<HTMLElement>("button, a")].filter((element) => accessibleName(element).startsWith(prefix));
	}

	/** The one button in `container` with this accessible name. */
	function buttonIn(container: HTMLElement, name: string): HTMLElement {
		const found = [...container.querySelectorAll<HTMLElement>("button")].filter((button) => accessibleName(button) === name);
		if (found.length !== 1) {
			throw new Error(`expected one button named "${name}" in the dialog, found ${found.length}`);
		}
		return found[0];
	}

	function dialogText(): string {
		const raw = activeDialog().textContent ?? "";
		return raw.split("\n").join(" ").split("\t").join(" ").split(" ").filter((part) => part !== "").join(" ");
	}

	function alertsIn(container: ParentNode): string {
		return [...container.querySelectorAll("[role=\"alert\"]")].map((alert) => alert.textContent ?? "").join(" ");
	}

	/** Lets the real clock run past the next tick of a countdown that ticks at most every second. */
	async function waitForTick() {
		await new Promise((resolve) => setTimeout(resolve, 1100));
		await settle();
	}

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe("Present on another device", () => {
		test("while live, asks for a code with an empty JSON body and shows it in a dialog, formatted, with the address to enter it at", async () => {
			serveCodes(async () => codeReply("K7P4QXM2", 300));
			await openPage();

			await click(buttonNamed(PAIR_NAME));

			expect(codeRequests()).toEqual([[CODES_URL, {}, jsonBody]]);
			const text = dialogText();
			expect(text).toContain("K7P4-QXM2");
			expect(text).toContain(`${window.location.host}/present`);
		});

		test("shows the time left, counting down, and says when the code has expired", async () => {
			serveCodes(async () => codeReply("K7P4QXM2", 90));
			await openPage();
			await click(buttonNamed(PAIR_NAME));
			expect(dialogText()).toContain("1:30");
			expect(dialogText().toLowerCase()).not.toContain("expired");

			vi.setSystemTime(NOW + 30_000);
			await waitForTick();
			expect(dialogText()).toContain("1:00");

			vi.setSystemTime(NOW + 95_000);
			await waitForTick();
			expect(dialogText().toLowerCase()).toContain("expired");
			expect(dialogText()).not.toContain("1:00");
		});

		test("New code asks for another and shows it in place of the first", async () => {
			serveCodes(async () => codeReply("K7P4QXM2", 300), async () => codeReply("HJ3NW9RT", 300));
			await openPage();
			await click(buttonNamed(PAIR_NAME));

			await click(buttonIn(activeDialog(), "New code"));

			expect(codeRequests()).toHaveLength(2);
			expect(codeRequests()[1]).toEqual([CODES_URL, {}, jsonBody]);
			expect(dialogText()).toContain("HJ3N-W9RT");
			expect(dialogText()).not.toContain("K7P4-QXM2");
		});

		test("New code after the first expired shows a fresh code and its full time", async () => {
			serveCodes(async () => codeReply("K7P4QXM2", 5), async () => codeReply("HJ3NW9RT", 305));
			await openPage();
			await click(buttonNamed(PAIR_NAME));
			vi.setSystemTime(NOW + 6_000);
			await waitForTick();
			expect(dialogText().toLowerCase()).toContain("expired");

			await click(buttonIn(activeDialog(), "New code"));

			expect(dialogText()).toContain("HJ3N-W9RT");
			expect(dialogText()).toContain("4:59");
			expect(dialogText().toLowerCase()).not.toContain("expired");
		});

		test.each([
			["the session has ended elsewhere (409)", () => Promise.reject(httpError(409, { error: "This session has ended." }, CODES_URL)), "This session has ended."],
			["an outage (503)", () => Promise.reject(httpError(503, { error: "The service is temporarily unavailable." }, CODES_URL)), "The service is temporarily unavailable."],
			["no connection", () => Promise.reject(networkError(CODES_URL)), "Cannot connect to server"],
		])("a failed request for a code, %s, shows its message in an alert in the dialog", async (_what, failure, message) => {
			serveCodes(failure);
			await openPage();

			await click(buttonNamed(PAIR_NAME));

			expect(alertsIn(activeDialog())).toContain(message);
		});

		test("an ended session offers no other device", async () => {
			sessionReply = async () => ({ status: 200, data: { session: sessionOf({ status: "ended", endedAt: "2026-11-17T11:00:00.000Z", updatedAt: "2026-11-17T11:00:00.000Z" }) } });
			await openPage();

			expect(controlsStartingWith(PAIR_NAME)).toHaveLength(0);
		});

		test("a session that ends while the page is open loses it", async () => {
			await openPage();
			expect(controlsStartingWith(PAIR_NAME)).toHaveLength(1);

			lastWatch().handlers.onState({
				sessionId: SESSION_ID,
				status: "ended",
				currentQuestionId: null,
				questionPhase: null,
				answerRevealed: false,
				resultsShown: false,
				updatedAt: "2026-11-17T10:02:00.000Z",
				qa: { open: false, slot: false, perMinute: 5 },
			});
			await settle();

			expect(controlsStartingWith(PAIR_NAME)).toHaveLength(0);
		});

		test("closing the dialog reads the number of projectors again, so one just paired can be disconnected", async () => {
			serveCodes(async () => codeReply("K7P4QXM2", 300));
			await openPage();
			expect(controlsStartingWith("Disconnect projectors")).toHaveLength(0);
			await click(buttonNamed(PAIR_NAME));
			const readsBefore = countReads();

			presentersReply = async () => ({ status: 200, data: { count: 1 } });
			await click(buttonIn(activeDialog(), "Close"));

			expect(noDialogOpen()).toBe(true);
			expect(countReads()).toBeGreaterThan(readsBefore);
			expect(controlsStartingWith("Disconnect projectors").map((control) => accessibleName(control))).toEqual(["Disconnect projectors (1)"]);
		});
	});

	describe("Disconnect projectors", () => {
		test("reads how many projectors are paired, and offers nothing while there are none", async () => {
			await openPage();

			expect(countReads()).toBeGreaterThanOrEqual(1);
			expect(controlsStartingWith("Disconnect projectors")).toHaveLength(0);
		});

		test("names how many are paired", async () => {
			presentersReply = async () => ({ status: 200, data: { count: 2 } });
			await openPage();

			expect(controlsStartingWith("Disconnect projectors").map((control) => accessibleName(control))).toEqual(["Disconnect projectors (2)"]);
		});

		test("an ended session offers no disconnect", async () => {
			presentersReply = async () => ({ status: 200, data: { count: 2 } });
			sessionReply = async () => ({ status: 200, data: { session: sessionOf({ status: "ended", endedAt: "2026-11-17T11:00:00.000Z", updatedAt: "2026-11-17T11:00:00.000Z" }) } });
			await openPage();

			expect(controlsStartingWith("Disconnect projectors")).toHaveLength(0);
		});

		test("asks first: Cancel sends nothing", async () => {
			presentersReply = async () => ({ status: 200, data: { count: 2 } });
			await openPage();

			await click(buttonNamed("Disconnect projectors (2)"));
			const dialog = activeDialog();
			await click(buttonIn(dialog, "Cancel"));

			expect(noDialogOpen()).toBe(true);
			expect(deletes()).toHaveLength(0);
			expect(controlsStartingWith("Disconnect projectors")).toHaveLength(1);
		});

		test("confirming sends DELETE with an empty JSON body, then the button goes as none are left", async () => {
			presentersReply = async () => ({ status: 200, data: { count: 2 } });
			mockedAxios.delete.mockImplementation(async (url: string) => {
				if (url === PRESENTERS_URL) {
					presentersReply = async () => ({ status: 200, data: { count: 0 } });
					return { status: 204, data: "" };
				}
				throw httpError(404, { error: "Not found." }, url);
			});
			await openPage();

			await click(buttonNamed("Disconnect projectors (2)"));
			const confirm = controlsStartingWith("Disconnect", activeDialog()).filter((control) => control.tagName === "BUTTON");
			expect(confirm, "the dialog has one button that disconnects").toHaveLength(1);
			await click(confirm[0]);

			expect(deletes()).toHaveLength(1);
			expect(deletes()[0][1]).toEqual(expect.objectContaining({ data: {}, headers: expect.objectContaining({ "Content-Type": "application/json" }) }));
			expect(noDialogOpen()).toBe(true);
			expect(controlsStartingWith("Disconnect projectors")).toHaveLength(0);
			expect(document.activeElement, "focus stays on the page").not.toBe(document.body);
		});

		test("a failed disconnect shows its message and keeps the button", async () => {
			presentersReply = async () => ({ status: 200, data: { count: 2 } });
			mockedAxios.delete.mockRejectedValueOnce(httpError(503, { error: "The service is temporarily unavailable." }, PRESENTERS_URL));
			await openPage();

			await click(buttonNamed("Disconnect projectors (2)"));
			const confirm = controlsStartingWith("Disconnect", activeDialog()).filter((control) => control.tagName === "BUTTON");
			expect(confirm, "the dialog has one button that disconnects").toHaveLength(1);
			await click(confirm[0]);

			expect(alertsIn(document)).toContain("The service is temporarily unavailable.");
			expect(controlsStartingWith("Disconnect projectors").map((control) => accessibleName(control))).toEqual(["Disconnect projectors (2)"]);
		});

		test("a count that cannot be read offers no disconnect and leaves the rest of the page working", async () => {
			presentersReply = () => Promise.reject(httpError(503, { error: "The service is temporarily unavailable." }, PRESENTERS_URL));
			await openPage();

			expect(controlsStartingWith("Disconnect projectors")).toHaveLength(0);
			expect(byId("end-session")).toBeTruthy();
			expect(controlsStartingWith(PAIR_NAME)).toHaveLength(1);
		});
	});
});

describe("session page: questions from students (F18)", () => {
	const slot = { ...mcqQuestion(3, { prompt: "What would you like to ask about week three?" }), type: QA_TYPE, content: {} };
	const askedIn = (n: number, text: string, questionId: string | null) => ({ id: uuid(7200 + n), text, askedAt: "2026-11-17T10:00:30.000Z", questionId });
	const stateOf = (overrides: Record<string, unknown>) => ({
		sessionId: SESSION_ID,
		status: "live" as const,
		currentQuestionId: null,
		questionPhase: null,
		answerRevealed: false,
		resultsShown: false,
		updatedAt: "2026-11-17T10:01:00.000Z",
		qa: { open: false, slot: false, perMinute: 5 },
		...overrides,
	}) as Parameters<SessionWatchHandlers["onState"]>[0];

	/** The section headed by that h2, or undefined when there is none. */
	function sectionHeaded(name: string): HTMLElement | undefined {
		const heading = [...document.querySelectorAll("h2")].find((element) => element.textContent?.trim() === name);
		return heading?.closest("section") ?? undefined;
	}

	function sectionText(name: string): string {
		return sectionHeaded(name)?.textContent?.replace(/\s+/g, " ") ?? "";
	}

	/** The one button with this accessible name inside a section. */
	function buttonIn(section: HTMLElement, name: string): HTMLElement {
		const found = [...section.querySelectorAll<HTMLElement>("button")].filter((button) => accessibleName(button) === name);
		expect(found, `one button named ${name}`).toHaveLength(1);
		return found[0];
	}

	test("after moving off a slot, its questions are listed under Questions from students, in a group named by its prompt", async () => {
		questionsReply = async () => ({ status: 200, data: { questions: [q1, q2, slot] } });
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ currentQuestionId: slot.id, questionPhase: "open" }) } });
		qaReply = async () => ({ status: 200, data: { questions: [askedIn(1, "Is there homework?", null), askedIn(2, "Can we go over question four?", slot.id)] } });
		await openPage();
		lastWatch().handlers.onWatched?.();
		await settle();
		expect(sectionText("Questions from students")).not.toContain("Can we go over question four?");

		lastWatch().handlers.onState(stateOf({ currentQuestionId: q1.id, questionPhase: "open" }));
		await settle();

		const listed = sectionText("Questions from students");
		expect(listed).toContain("Is there homework?");
		expect(listed).toContain("Asked during Q&A slots");
		expect(listed).toContain("What would you like to ask about week three?");
		expect(listed).toContain("Can we go over question four?");
	});

	test("the questions of a slot no longer in the collection are listed in a group named A Q&A slot", async () => {
		qaReply = async () => ({ status: 200, data: { questions: [askedIn(3, "Will the slides be online?", uuid(6999))] } });
		await openPage();
		lastWatch().handlers.onWatched?.();
		await settle();

		const listed = sectionText("Questions from students");
		expect(listed).toContain("A Q&A slot");
		expect(listed).toContain("Will the slides be online?");
	});

	test("a failed read shows with Try again even with Q&A off and nothing held", async () => {
		const ended = { status: "ended", endedAt: "2026-11-17T11:00:00.000Z", updatedAt: "2026-11-17T11:00:00.000Z" };
		sessionReply = async () => ({ status: 200, data: { session: sessionOf(ended) } });
		qaReply = () => Promise.reject(httpError(503, { error: "The service is temporarily unavailable." }));
		await openPage();

		const section = sectionHeaded("Questions from students");
		expect(section, "the section shows to say the read failed").toBeDefined();
		expect(section!.textContent).toContain("The service is temporarily unavailable.");

		qaReply = async () => ({ status: 200, data: { questions: [askedIn(4, "Is there homework?", null)] } });
		buttonIn(section!, "Try again").click();
		await settle();
		expect(sectionText("Questions from students")).toContain("Is there homework?");
		expect(sectionText("Questions from students")).not.toContain("The service is temporarily unavailable.");
	});

	test("a slot's results offer Try again beside a failed read of its questions", async () => {
		questionsReply = async () => ({ status: 200, data: { questions: [q1, q2, slot] } });
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ currentQuestionId: slot.id, questionPhase: "open" }) } });
		qaReply = () => Promise.reject(httpError(503, { error: "The service is temporarily unavailable." }));
		await openPage();
		lastWatch().handlers.onWatched?.();
		await settle();

		const results = sectionHeaded("Results");
		expect(results, "the slot's results").toBeDefined();
		expect(results!.textContent).toContain("The service is temporarily unavailable.");

		qaReply = async () => ({ status: 200, data: { questions: [askedIn(5, "Can we go over question four?", slot.id)] } });
		buttonIn(results!, "Try again").click();
		await settle();
		expect(results!.textContent).toContain("Can we go over question four?");
	});

	test("with a slot on screen, a PUT whose session:state arrives first, with the same updatedAt, still turns Q&A on", async () => {
		questionsReply = async () => ({ status: 200, data: { questions: [q1, q2, slot] } });
		sessionReply = async () => ({ status: 200, data: { session: sessionOf({ currentQuestionId: slot.id, questionPhase: "closed" }) } });
		await openPage();
		expect(sectionHeaded("Questions from students"), "Q&A was never on").toBeUndefined();

		const pending = deferred<unknown>();
		mockedAxios.put.mockImplementationOnce(() => pending.promise);
		const toggle = [...document.querySelectorAll<HTMLInputElement>("input")].find((input) => accessibleName(input) === "Let students ask questions");
		toggle!.click();
		await settle();

		const savedAt = "2026-11-17T10:01:00.000Z";
		lastWatch().handlers.onState(stateOf({ currentQuestionId: slot.id, questionPhase: "closed", updatedAt: savedAt, qa: { open: true, slot: true, perMinute: 5 } }));
		await settle();
		pending.resolve({ status: 200, data: { session: sessionOf({ currentQuestionId: slot.id, questionPhase: "closed", updatedAt: savedAt, qa: { enabled: true, perMinute: 5 } }) } });
		await settle();

		expect(sectionHeaded("Questions from students"), "Q&A is on, so the list shows").toBeDefined();
	});
});
