import type { PresenterScreen } from "@engageed/shared";
import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SessionWatchHandlers } from "../../../../src/realtime/sessionSocket";
import { resetAuth, setUser } from "../../../../src/stores/auth";
import { mcqStudentView, PRESENTER_SESSION_ID, presenterScreen, screenQuestion, stamp, stateOf, storedMcq } from "../../../presenterFixtures";
import { uuid } from "../../../questionFixtures";
import { type MockedAxios, mountRoute, router, settle, stubVisualViewport } from "../../../questions";
import { deferred, httpError, instructor } from "../../../utils";

/*
 * F19 review findings on /sessions/<id>/present: moving from one session's
 * presenter view to another's, in the same window, shows and watches the
 * second session, though its screen is stamped before the first's; and
 * live updates that stop say so beside the reconnecting line, not below the
 * screen.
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
	return { default: { toString }, toString };
});

const mockedAxios = axios as unknown as MockedAxios;

const OTHER_SESSION_ID = uuid(901);
const q1 = storedMcq(1, "What is 2 + 2?");

const screens = new Map<string, PresenterScreen>([
	[PRESENTER_SESSION_ID, presenterScreen({ updatedAt: stamp(9), question: screenQuestion({ id: q1.id, view: mcqStudentView(q1) }) })],
	[OTHER_SESSION_ID, presenterScreen({ sessionId: OTHER_SESSION_ID, joinCode: "QW3RTY", updatedAt: stamp(1) })],
]);

/** A reply the other session's screen waits for, when a test holds it back. */
let heldOtherReply: Promise<unknown> | null = null;

function serve() {
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (heldOtherReply && url === `/api/sessions/${OTHER_SESSION_ID}/screen`) {
			return heldOtherReply;
		}
		for (const [sessionId, screen] of screens) {
			if (url === `/api/sessions/${sessionId}/screen`) {
				return { status: 200, data: { screen } };
			}
		}
		if (url === "/api/auth/me") {
			return { status: 200, data: { user: instructor } };
		}
		throw httpError(404, { error: "Not found." }, url);
	});
}

function pageText(): string {
	const raw = document.body.textContent ?? "";
	return raw.split("\n").join(" ").split("\t").join(" ").split(" ").filter((part) => part !== "").join(" ");
}

let wrapper: VueWrapper | undefined;

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
	live.watches.length = 0;
	heldOtherReply = null;
	serve();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("moving to another session's presenter view", () => {
	test("shows the other session and watches it, and stops watching the first", async () => {
		wrapper = await mountRoute(`/sessions/${PRESENTER_SESSION_ID}/present`);
		expect(pageText()).toContain("Question 1");

		await router.push(`/sessions/${OTHER_SESSION_ID}/present`);
		await settle();

		expect(pageText()).toContain("QW3RTY");
		expect(pageText()).not.toContain("Question 1");
		expect(live.watches.at(-1)?.sessionId).toBe(OTHER_SESSION_ID);
		expect(live.watches[0].stop).toHaveBeenCalled();
	});

	test("while the other session's screen loads, says so, and no longer shows the first's", async () => {
		wrapper = await mountRoute(`/sessions/${PRESENTER_SESSION_ID}/present`);
		expect(pageText()).toContain("Question 1");
		const pending = deferred();
		heldOtherReply = pending.promise;

		await router.push(`/sessions/${OTHER_SESSION_ID}/present`);
		await settle();

		expect(pageText()).toContain("Loading");
		expect(pageText()).not.toContain("Question 1");

		pending.resolve({ status: 200, data: { screen: screens.get(OTHER_SESSION_ID) } });
		await settle();
		expect(pageText()).toContain("QW3RTY");
	});

	test("takes the other session's states, not the first's", async () => {
		wrapper = await mountRoute(`/sessions/${PRESENTER_SESSION_ID}/present`);
		await router.push(`/sessions/${OTHER_SESSION_ID}/present`);
		await settle();

		const other = screens.get(OTHER_SESSION_ID)!;
		live.watches.at(-1)!.handlers.onState(stateOf(other, { status: "ended", updatedAt: stamp(2) }));
		await settle();

		expect(pageText()).toContain("This session has ended");
	});
});

describe("live updates that stop", () => {
	test("say so in a status region at the top of the screen", async () => {
		wrapper = await mountRoute(`/sessions/${PRESENTER_SESSION_ID}/present`);

		live.watches.at(-1)!.handlers.onStopped?.({ reason: "signed-out" });
		await settle();

		const regions = [...document.querySelectorAll("[role=\"status\"], [role=\"alert\"]")];
		const region = regions.find((candidate) => (candidate.textContent ?? "").includes("Live updates stopped"));
		expect(region, "a status region saying live updates stopped").toBeDefined();
		const heading = document.querySelector("h1")!;
		expect(region!.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING, "before the question's heading").toBeTruthy();
	});
});
