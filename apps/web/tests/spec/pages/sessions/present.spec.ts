import type { PresenterScreen } from "@engageed/shared";
import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SessionWatchHandlers } from "../../../../src/realtime/sessionSocket";
import { resetAuth, setUser } from "../../../../src/stores/auth";
import { mcqFullView, mcqResults, mcqStudentView, PRESENTER_JOIN_CODE, PRESENTER_SESSION_ID, presenterScreen, screenQuestion, stamp, stateOf, storedMcq } from "../../../presenterFixtures";
import { accessibleName, type MockedAxios, mountRoute, router, settle, stubVisualViewport } from "../../../questions";
import { deferred, httpError, instructor } from "../../../utils";

/*
 * F19, slice web-screen (ADR-017): the projector in the instructor's own
 * signed-in window, /sessions/<id>/present. It reads
 * `GET /api/sessions/:sessionId/screen`, watches the session through
 * `session:watch` (`watchSession`, whose instructor room also carries
 * results while they are hidden), and draws the screen full page, with no
 * app bar. The Socket.IO module is replaced by a fake that hands the page's
 * handlers to the test, as the live page's spec does.
 */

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

vi.mock("qrcode", () => {
	const svg = "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>";
	const toString = async () => svg;
	const toDataURL = async () => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
	return { default: { toString, toDataURL }, toString, toDataURL };
});

const mockedAxios = axios as unknown as MockedAxios;

const PAGE = `/sessions/${PRESENTER_SESSION_ID}/present`;
const SCREEN_URL = `/api/sessions/${PRESENTER_SESSION_ID}/screen`;

const q1 = storedMcq(1, "What is 2 + 2?");
const q2 = storedMcq(2, "Which are prime?");

/** Question 1 open as students see it. */
const studentScreen = (responseCount = 0, updatedAt = stamp(1)) =>
	presenterScreen({ updatedAt, question: screenQuestion({ id: q1.id, view: mcqStudentView(q1), responseCount }) });

/** Question 1 with its results shown: 3 chose the right option, 1 the wrong one. */
const shownScreen = (updatedAt = stamp(2)) =>
	presenterScreen({
		updatedAt,
		question: screenQuestion({ id: q1.id, view: mcqFullView(q1, false), resultsShown: true, responseCount: 4, results: mcqResults(q1, 3, 1, 2) }),
	});

type Reply = () => Promise<unknown>;
let screenReply: Reply;

function replyWith(screen: PresenterScreen): Reply {
	return async () => ({ status: 200, data: { screen } });
}

function serve() {
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === SCREEN_URL) {
			return screenReply();
		}
		if (url === "/api/auth/me") {
			return { status: 200, data: { user: instructor } };
		}
		throw httpError(404, { error: "Not found." }, url);
	});
}

const screenReads = () => mockedAxios.get.mock.calls.filter(([url]) => url === SCREEN_URL).length;
/** The page's latest watch, failing by name when it has none. */
function lastWatch() {
	expect(live.watches.length, "the page watches the session").toBeGreaterThan(0);
	return live.watches.at(-1)!;
}

/** The page's text with its white space collapsed. */
function pageText(): string {
	const raw = document.body.textContent ?? "";
	return raw.split("\n").join(" ").split("\t").join(" ").split(" ").filter((part) => part !== "").join(" ");
}

let wrapper: VueWrapper | undefined;

async function openPage(path = PAGE) {
	wrapper = await mountRoute(path);
	return wrapper;
}

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
	live.watches.length = 0;
	screenReply = replyWith(presenterScreen());
	serve();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("the projector page", () => {
	test("reads the session's screen and shows how to join", async () => {
		await openPage();

		expect(screenReads()).toBeGreaterThanOrEqual(1);
		expect(pageText()).toContain(PRESENTER_JOIN_CODE);
		expect(pageText()).toContain(`Join at ${window.location.host}/join`);
	});

	test("watches the session for live updates, and stops when it is left", async () => {
		await openPage();

		expect(live.watches).toHaveLength(1);
		expect(lastWatch().sessionId).toBe(PRESENTER_SESSION_ID);

		wrapper!.unmount();
		wrapper = undefined;
		expect(lastWatch().stop).toHaveBeenCalled();
	});

	test("shows the question on screen", async () => {
		screenReply = replyWith(studentScreen(2));
		await openPage();

		expect(pageText()).toContain("Question 1");
		expect(pageText()).toContain("What is 2 + 2?");
		expect(pageText()).toContain("2 answers");
	});

	test("has no app bar: it is the whole window", async () => {
		await openPage();

		expect(pageText()).toContain(PRESENTER_JOIN_CODE);
		expect(document.querySelector("header")).toBeNull();
		expect([...document.querySelectorAll("button")].map((button) => accessibleName(button))).not.toContain("Log out");
	});

	test("says while it is loading, then shows the screen", async () => {
		const pending = deferred();
		screenReply = () => pending.promise;
		await openPage();
		expect(pageText()).toContain("Loading");

		pending.resolve({ status: 200, data: { screen: presenterScreen() } });
		await settle();
		expect(pageText()).toContain(PRESENTER_JOIN_CODE);
	});

	test("a session that does not exist, or is another instructor's, shows a sentence and watches nothing", async () => {
		screenReply = () => Promise.reject(httpError(404, { error: "Session not found." }, SCREEN_URL));
		await openPage();

		expect(pageText().toLowerCase()).toContain("not found");
		expect(live.watches).toHaveLength(0);
	});

	test("a signed-out visitor is sent to sign in, and comes back here after", async () => {
		resetAuth();
		mockedAxios.get.mockImplementation(async (url: string) => {
			if (url === "/api/auth/me") {
				throw httpError(401, { error: "You are not signed in." }, url);
			}
			return screenReply();
		});
		await openPage();

		expect(router.currentRoute.value.path).toBe("/");
		expect(router.currentRoute.value.query.returnTo).toBe(PAGE);
		expect(screenReads()).toBe(0);
	});
});

describe("live updates", () => {
	test("results shown: fetches the screen again, which carries them, and shows them", async () => {
		screenReply = replyWith(studentScreen(4));
		await openPage();
		const readsBefore = screenReads();
		expect(pageText()).not.toContain("75%");

		screenReply = replyWith(shownScreen(stamp(2)));
		lastWatch().handlers.onState(stateOf(studentScreen(4), { resultsShown: true, updatedAt: stamp(2) }));
		await settle();

		expect(screenReads()).toBeGreaterThan(readsBefore);
		expect(pageText()).toContain("75%");
		expect(pageText()).not.toContain("Correct");
	});

	test("another question on screen: fetches the screen again and shows it", async () => {
		screenReply = replyWith(studentScreen());
		await openPage();

		screenReply = replyWith(presenterScreen({ updatedAt: stamp(3), question: screenQuestion({ id: q2.id, number: 2, view: mcqStudentView(q2) }) }));
		lastWatch().handlers.onState(stateOf(studentScreen(), { currentQuestionId: q2.id, updatedAt: stamp(3) }));
		await settle();

		expect(pageText()).toContain("Question 2");
		expect(pageText()).toContain("Which are prime?");
	});

	test("the screen cleared: shows how to join again", async () => {
		screenReply = replyWith(studentScreen());
		await openPage();

		lastWatch().handlers.onState(stateOf(studentScreen(), { currentQuestionId: null, questionPhase: null, updatedAt: stamp(3) }));
		await settle();

		expect(pageText()).not.toContain("Question 1");
		expect(pageText()).toContain(`Join at ${window.location.host}/join`);
	});

	test("the session ended: says so", async () => {
		screenReply = replyWith(studentScreen());
		await openPage();

		lastWatch().handlers.onState(stateOf(studentScreen(), { status: "ended", currentQuestionId: null, questionPhase: null, updatedAt: stamp(3) }));
		await settle();

		expect(pageText()).toContain("This session has ended");
	});

	test("the question closed: says answers are closed", async () => {
		screenReply = replyWith(studentScreen());
		await openPage();

		lastWatch().handlers.onState(stateOf(studentScreen(), { questionPhase: "closed", updatedAt: stamp(3) }));
		await settle();

		expect(pageText()).toContain("Answers closed");
	});

	test("results pushed while hidden update the answer count, and show nothing of the results", async () => {
		screenReply = replyWith(studentScreen(1));
		await openPage();

		lastWatch().handlers.onResults?.(mcqResults(q1, 3, 2, 4) as never);
		await settle();

		expect(pageText()).toContain("5 answers");
		expect(pageText()).not.toContain("60%");
	});

	test("results pushed while shown replace them by version, and a hide takes them away", async () => {
		screenReply = replyWith(shownScreen(stamp(2)));
		await openPage();
		expect(pageText()).toContain("75%");

		lastWatch().handlers.onResults?.(mcqResults(q1, 1, 1, 3) as never);
		await settle();
		expect(pageText()).toContain("50%");
		expect(pageText()).toContain("2 answers");

		lastWatch().handlers.onResults?.(mcqResults(q1, 9, 1, 1) as never);
		await settle();
		expect(pageText(), "an older push is dropped").toContain("50%");

		screenReply = replyWith(studentScreen(2, stamp(3)));
		lastWatch().handlers.onState(stateOf(shownScreen(stamp(2)), { resultsShown: false, updatedAt: stamp(3) }));
		await settle();
		expect(pageText()).not.toContain("50%");
		expect(pageText()).not.toContain("%");
	});

	test("says it is reconnecting while the connection is down, and fetches the screen again once back", async () => {
		await openPage();
		lastWatch().handlers.onConnectionChange(true);
		await settle();
		expect(pageText()).not.toContain("Reconnecting");

		lastWatch().handlers.onConnectionChange(false);
		await settle();
		expect(pageText()).toContain("Reconnecting…");

		const readsBefore = screenReads();
		screenReply = replyWith(studentScreen(0, stamp(5)));
		lastWatch().handlers.onConnectionChange(true);
		lastWatch().handlers.onReconnect();
		lastWatch().handlers.onWatched?.();
		await settle();

		expect(pageText()).not.toContain("Reconnecting");
		expect(screenReads()).toBeGreaterThan(readsBefore);
		expect(pageText()).toContain("Question 1");
	});
});
