import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as registry from "../../../../src/question-types";
import type { StudentWatchHandlers } from "../../../../src/realtime/studentSocket";
import { byId, type MockedAxios, mountRoute, settle, stubVisualViewport, type } from "../../../questions";
import { httpError } from "../../../utils";

// B3 (ADR-015): a type's student components are fetched by its
// `loadStudentComponents()`, so a student's page preloads every installed
// type's student components right after the
// student joins, and nothing is fetched while a question opens over a busy
// lecture hall's wifi. The registry's preload is replaced by a spy, so these
// tests see when the join page asks for it; the student socket by a fake.

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

vi.mock("../../../../src/question-types", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../../src/question-types")>();
	return { ...actual, preloadQuestionTypes: vi.fn(async () => undefined) };
});

vi.mock("../../../../src/realtime/studentSocket", () => ({
	watchAsStudent: (_sessionId: string, _handlers: StudentWatchHandlers) => () => undefined,
}));

const mockedAxios = axios as unknown as MockedAxios;
const preload = vi.mocked(registry).preloadQuestionTypes;

const CODE = "K7PX3M";
const SESSION_ID = "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35";
const ME = "/api/participants/me";

function participant(status: "live" | "ended" = "live") {
	return {
		participant: { id: "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b", displayName: "Sam" },
		session: {
			sessionId: SESSION_ID,
			status,
			currentQuestionId: null,
			questionPhase: null,
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-19T10:00:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
			joinCode: CODE,
			collectionTitle: "Week 3 quiz",
		},
	};
}

/** What `GET /api/participants/me` answers with next; 401 (not joined) by default. */
let meReply: () => Promise<unknown>;

let wrapper: VueWrapper | undefined;

const heading = () => document.querySelector("h1")?.textContent ?? "";

/** Fills in the name and submits the join form, as the student does. */
async function joinAs(name: string) {
	await type("join-name-field", name);
	byId("join-name-field").closest("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
	await settle();
}

beforeEach(() => {
	document.body.innerHTML = "";
	meReply = async () => {
		throw httpError(401, { error: "You have not joined a session." }, ME);
	};
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === ME) {
			return meReply();
		}
		throw httpError(404, { error: "Not found." }, url);
	});
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("the join page preloads every installed type's components", () => {
	test("once the student has joined from the form, and not before", async () => {
		wrapper = await mountRoute(`/join/${CODE}`);
		expect(preload, "nothing is preloaded while the form shows").not.toHaveBeenCalled();
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: participant() });

		await joinAs("Sam");

		expect(heading()).toMatch(/You[’']re in as Sam/);
		expect(preload).toHaveBeenCalledTimes(1);
	});

	test("when a browser that already joined this live session opens its link again", async () => {
		meReply = async () => ({ status: 200, data: participant() });

		wrapper = await mountRoute(`/join/${CODE}`);

		expect(heading()).toMatch(/You[’']re in as Sam/);
		expect(preload).toHaveBeenCalledTimes(1);
	});

	test("not when joining fails", async () => {
		wrapper = await mountRoute(`/join/${CODE}`);
		mockedAxios.post.mockRejectedValueOnce(httpError(404, { error: "No live session has that code." }, "/api/participants"));

		await joinAs("Sam");

		expect(document.getElementById("join-name-field")).not.toBeNull();
		expect(preload).not.toHaveBeenCalled();
	});

	test("not for a participant of an earlier session with this code, which has ended", async () => {
		meReply = async () => ({ status: 200, data: participant("ended") });

		wrapper = await mountRoute(`/join/${CODE}`);

		expect(document.getElementById("join-name-field")).not.toBeNull();
		expect(preload).not.toHaveBeenCalled();
	});

	test("a preload that fails does not stop the student joining", async () => {
		preload.mockRejectedValueOnce(new Error("Failed to fetch dynamically imported module"));
		wrapper = await mountRoute(`/join/${CODE}`);
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: participant() });

		await joinAs("Sam");

		expect(preload).toHaveBeenCalledTimes(1);
		expect(heading()).toMatch(/You[’']re in as Sam/);
		expect(document.querySelector("[role=alert]")).toBeNull();
	});
});
