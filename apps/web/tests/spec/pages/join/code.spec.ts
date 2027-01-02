import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { LIVE_UPDATES_UNAVAILABLE_MESSAGE } from "../../../../src/realtime/sessionSocket";
import type { StudentWatchHandlers } from "../../../../src/realtime/studentSocket";
import { byId, type MockedAxios, mountRoute, router, settle, stubVisualViewport, type } from "../../../questions";
import { deferred, httpError, networkError } from "../../../utils";

// Component tests for the student's join link beyond the acceptance spec:
// focus, how a stop of the live updates is shown, and which answers from
// `GET /api/participants/me` show the form. The student socket module is
// replaced by a fake that hands the page's handlers to the test.

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const live = vi.hoisted(() => ({
	watches: [] as { sessionId: string, handlers: StudentWatchHandlers, stop: ReturnType<typeof vi.fn> }[],
}));

vi.mock("../../../../src/realtime/studentSocket", () => ({
	watchAsStudent: (sessionId: string, handlers: StudentWatchHandlers) => {
		const stop = vi.fn();
		live.watches.push({ sessionId, handlers, stop });
		return stop;
	},
}));

const mockedAxios = axios as unknown as MockedAxios;

const CODE = "K7PX3M";
const SESSION_ID = "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35";
const ME = "/api/participants/me";
const JOIN = "/api/participants";
const ME_QUESTION = "/api/participants/me/question";
const QUESTION = {
	id: "8b1e2c3d-4f5a-4b6c-8d7e-9f0a1b2c3d4e",
	type: "io.github.m-messer.engageed.mcq",
	prompt: "Favourite colour?",
	content: {
		allowMultiple: false,
		options: [
			{ id: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d", text: "Red" },
			{ id: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e", text: "Blue" },
		],
	},
};

function participant(overrides: { status?: "live" | "ended", joinCode?: string, displayName?: string } = {}) {
	return {
		participant: { id: "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b", displayName: overrides.displayName ?? "Sam" },
		session: {
			sessionId: SESSION_ID,
			status: overrides.status ?? "live",
			currentQuestionId: null,
			questionPhase: null,
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-19T10:00:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
			joinCode: overrides.joinCode ?? CODE,
			collectionTitle: "Week 3 quiz",
		},
	};
}

/** What `GET /api/participants/me` answers with next; 401 (not joined) by default. */
let meReply: () => Promise<unknown>;

let wrapper: VueWrapper | undefined;

function text(): string {
	return document.body.textContent?.replace(/\s+/g, " ") ?? "";
}

function heading(): HTMLElement | null {
	return document.querySelector("h1");
}

const lastWatch = () => live.watches.at(-1)!;

beforeEach(() => {
	document.body.innerHTML = "";
	live.watches.length = 0;
	meReply = async () => {
		throw httpError(401, { error: "You have not joined a session." }, ME);
	};
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === ME) {
			return meReply();
		}
		if (url === ME_QUESTION) {
			return { status: 200, data: { question: QUESTION, phase: "open", answer: null, feedback: null } };
		}
		throw httpError(404, { error: "Not found." }, url);
	});
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("joining from /join", () => {
	test("focus lands on the \"You're in as\" heading once the join link has loaded", async () => {
		wrapper = await mountRoute("/join");
		const me = deferred<unknown>();
		meReply = () => me.promise;
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: participant() });

		await type("join-code-field", CODE);
		await type("join-name-field", "Sam");
		byId("join-code-field").closest("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
		await settle();
		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(`/join/${CODE}`));
		await settle();
		// The router has focused the loading view's heading by now.
		expect(document.activeElement?.tagName).toBe("H1");

		me.resolve({ status: 200, data: participant() });
		await settle();

		expect(heading()?.textContent).toMatch(/You[’']re in as Sam/);
		expect(document.activeElement).toBe(heading());
	});
});

describe("what GET /api/participants/me shows", () => {
	test("a participant of this code's live session sees the waiting view", async () => {
		meReply = async () => ({ status: 200, data: participant() });

		wrapper = await mountRoute(`/join/${CODE}`);

		expect(heading()?.textContent).toMatch(/You[’']re in as Sam/);
		expect(document.getElementById("join-name-field")).toBeNull();
	});

	test("a participant of an ended session with this code sees the form and a note that it has ended", async () => {
		// Codes are unique only among sessions that have not ended: this one may now be another live session's.
		meReply = async () => ({ status: 200, data: participant({ status: "ended" }) });

		wrapper = await mountRoute(`/join/${CODE}`);

		expect(text()).not.toMatch(/You[’']re in as/);
		expect(document.getElementById("join-name-field")).not.toBeNull();
		expect(byId("join-earlier-ended").textContent).toMatch(/session you joined before has ended/i);
	});

	test("the note goes once the student joins again", async () => {
		meReply = async () => ({ status: 200, data: participant({ status: "ended" }) });
		wrapper = await mountRoute(`/join/${CODE}`);
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: participant({ displayName: "Sam" }) });

		await type("join-name-field", "Sam");
		byId("join-name-field").closest("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
		await settle();

		expect(heading()?.textContent).toMatch(/You[’']re in as Sam/);
		expect(document.getElementById("join-earlier-ended")).toBeNull();
		expect(text()).toMatch(/wait/i);
	});
});

describe("when GET /api/participants/me fails", () => {
	test.each([
		["an outage (503)", () => httpError(503, { error: "The service is unavailable. Try again shortly." }, ME)],
		["no connection", () => networkError(ME)],
	])("%s shows the form, not the loading view", async (_what, failure) => {
		meReply = async () => {
			throw failure();
		};

		wrapper = await mountRoute(`/join/${CODE}`);

		expect(document.getElementById("join-loading")).toBeNull();
		expect(document.getElementById("join-name-field")).not.toBeNull();
		expect(live.watches).toHaveLength(0);
	});
});

describe("a stale answer from GET /api/participants/me", () => {
	const OTHER_CODE = "Q4WN8R";

	test("is ignored once the link has changed to another code", async () => {
		const first = deferred<unknown>();
		meReply = () => first.promise;
		wrapper = await mountRoute(`/join/${CODE}`);
		meReply = async () => {
			throw httpError(401, { error: "You have not joined a session." }, ME);
		};

		await router.push(`/join/${OTHER_CODE}`);
		await settle();
		expect(document.getElementById("join-name-field")).not.toBeNull();

		// The first answer, for a participant of the new code, arrives late.
		first.resolve({ status: 200, data: participant({ joinCode: OTHER_CODE }) });
		await settle();

		expect(text()).not.toMatch(/You[’']re in as/);
		expect(document.getElementById("join-name-field")).not.toBeNull();
		expect(live.watches).toHaveLength(0);
	});

	test("does not end the loading view of the newer load", async () => {
		const first = deferred<unknown>();
		const second = deferred<unknown>();
		// The first answers with whatever it is resolved with, thrown: a failure.
		meReply = () => first.promise.then((failure) => {
			throw failure;
		});
		wrapper = await mountRoute(`/join/${CODE}`);
		meReply = () => second.promise;

		await router.push(`/join/${OTHER_CODE}`);
		await settle();
		first.resolve(httpError(401, { error: "You have not joined a session." }, ME));
		await settle();

		expect(document.getElementById("join-loading")).not.toBeNull();
		expect(document.getElementById("join-name-field")).toBeNull();

		second.resolve({ status: 200, data: participant({ joinCode: OTHER_CODE }) });
		await settle();
		expect(heading()?.textContent).toMatch(/You[’']re in as Sam/);
	});
});

describe("when the live updates stop", () => {
	test("shows the stop's message when it gives one", async () => {
		meReply = async () => ({ status: 200, data: participant() });
		wrapper = await mountRoute(`/join/${CODE}`);
		expect(lastWatch().sessionId).toBe(SESSION_ID);

		lastWatch().handlers.onStopped({ reason: "error", message: "You have not joined this session." });
		await settle();

		expect(byId("student-live-updates-stopped").textContent).toContain("You have not joined this session.");
	});

	test("says live updates are unavailable when the browser is no longer in the session", async () => {
		meReply = async () => ({ status: 200, data: participant() });
		wrapper = await mountRoute(`/join/${CODE}`);

		lastWatch().handlers.onStopped({ reason: "signed-out" });
		await settle();

		expect(byId("student-live-updates-stopped").textContent).toContain(LIVE_UPDATES_UNAVAILABLE_MESSAGE);
	});

	test("an ended state from the socket stops watching and says the session has ended", async () => {
		meReply = async () => ({ status: 200, data: participant() });
		wrapper = await mountRoute(`/join/${CODE}`);
		const watch = lastWatch();

		watch.handlers.onState({
			sessionId: SESSION_ID,
			status: "ended",
			currentQuestionId: null,
			questionPhase: null,
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-19T10:05:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();

		expect(watch.stop).toHaveBeenCalled();
		expect(byId("student-status").textContent).toMatch(/has ended/i);
	});
});

describe("when a question opens", () => {
	test("focus on the waiting heading moves to the question's prompt, and the question is announced", async () => {
		meReply = async () => ({ status: 200, data: participant() });
		wrapper = await mountRoute(`/join/${CODE}`);
		heading()!.focus();
		expect(document.activeElement?.textContent).toMatch(/You[’']re in as Sam/);

		lastWatch().handlers.onState({
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: QUESTION.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-19T10:01:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();

		// The h1 is now "Question", and the prompt below it takes focus (ADR-005).
		const prompt = byId(`student-question-${QUESTION.id}-prompt`);
		expect(heading()?.textContent?.trim()).toBe("Question");
		expect(prompt.textContent?.trim()).toBe(QUESTION.prompt);
		expect(document.activeElement).toBe(prompt);
		expect(byId("student-question-status").textContent?.trim()).toBe("A new question is open.");
	});
});
