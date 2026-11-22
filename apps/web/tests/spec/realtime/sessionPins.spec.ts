import type { SessionPin } from "@engageed/shared";
import { flushPromises } from "@vue/test-utils";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ref } from "vue";
import * as sessionsApi from "../../../src/api/sessions";
import { useSessionPins } from "../../../src/realtime/sessionPins";
import { uuid } from "../../questionFixtures";
import { deferred, httpError } from "../../utils";

vi.mock("../../../src/api/sessions", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/api/sessions")>();
	return { ...actual, getSessionPins: vi.fn() };
});

const api = vi.mocked(sessionsApi);

const SESSION = uuid(900);
const OTHER_SESSION = uuid(901);
const Q1 = uuid(1);
const Q2 = uuid(2);
const Q3 = uuid(3);

const REOPEN_SHOWS_EDIT = "Reopen to show the edited version";
const SHOWS_NEXT_SESSION = "Edited: shows from the next session";

function pin(questionId: string, editedSincePinned: boolean, answeredInSession: boolean): SessionPin {
	return { questionId, editedSincePinned, answeredInSession };
}

function setup() {
	const sessionId = ref<string | null>(SESSION);
	return { sessionId, pins: useSessionPins(() => sessionId.value) };
}

beforeEach(() => {
	api.getSessionPins.mockReset();
});

describe("useSessionPins", () => {
	test("has no notes until fetched; then notes each edited question by whether anyone in the session answered it", async () => {
		const { pins } = setup();
		expect(pins.noteFor(Q1)).toBeNull();
		api.getSessionPins.mockResolvedValueOnce([pin(Q1, true, false), pin(Q2, true, true), pin(Q3, false, true)]);

		await pins.refetch();

		expect(api.getSessionPins).toHaveBeenCalledWith(SESSION);
		expect(pins.noteFor(Q1)).toBe(REOPEN_SHOWS_EDIT);
		expect(pins.noteFor(Q2)).toBe(SHOWS_NEXT_SESSION);
		expect(pins.noteFor(Q3)).toBeNull();
		expect(pins.noteFor(uuid(4))).toBeNull();
	});

	test("a failed fetch drops the notes without saying anything", async () => {
		const { pins } = setup();
		api.getSessionPins.mockResolvedValueOnce([pin(Q1, true, false)]);
		await pins.refetch();
		api.getSessionPins.mockRejectedValueOnce(httpError(500, { error: "Something went wrong on our side." }));

		await expect(pins.refetch()).resolves.toBeUndefined();

		expect(pins.noteFor(Q1)).toBeNull();
	});

	test("an older reply arriving after a newer one is dropped", async () => {
		const { pins } = setup();
		const older = deferred<SessionPin[]>();
		const newer = deferred<SessionPin[]>();
		api.getSessionPins.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);

		const first = pins.refetch();
		const second = pins.refetch();
		newer.resolve([pin(Q1, false, false)]);
		await second;
		older.resolve([pin(Q1, true, false)]);
		await first;

		expect(pins.noteFor(Q1)).toBeNull();
	});

	test("reset clears the notes and drops a reply in flight, and nothing is fetched without a session", async () => {
		const { sessionId, pins } = setup();
		const pending = deferred<SessionPin[]>();
		api.getSessionPins.mockReturnValueOnce(pending.promise);

		const fetching = pins.refetch();
		pins.reset();
		pending.resolve([pin(Q1, true, false)]);
		await fetching;
		await flushPromises();
		expect(pins.noteFor(Q1)).toBeNull();

		sessionId.value = null;
		await pins.refetch();
		expect(api.getSessionPins).toHaveBeenCalledTimes(1);

		sessionId.value = OTHER_SESSION;
		api.getSessionPins.mockResolvedValueOnce([pin(Q2, true, true)]);
		await pins.refetch();
		expect(api.getSessionPins).toHaveBeenLastCalledWith(OTHER_SESSION);
		expect(pins.noteFor(Q2)).toBe(SHOWS_NEXT_SESSION);
	});
});
