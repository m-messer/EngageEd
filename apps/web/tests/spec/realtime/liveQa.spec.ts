import type { QaQuestion } from "@engageed/shared";
import { flushPromises } from "@vue/test-utils";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ref } from "vue";
import * as sessionsApi from "../../../src/api/sessions";
import { useLiveQa } from "../../../src/realtime/liveQa";
import { uuid } from "../../questionFixtures";
import { deferred, httpError } from "../../utils";

// The audience questions of a session as its instructor watches them (F18):
// `GET …/qa` with the instructor room's pushes laid over it by id.

vi.mock("../../../src/api/sessions", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/api/sessions")>();
	return { ...actual, listSessionQa: vi.fn() };
});

const api = vi.mocked(sessionsApi);

const SESSION = uuid(900);
const OTHER_SESSION = uuid(901);

function asked(n: number, text = `Question ${n}`): QaQuestion {
	return { id: uuid(n), text, askedAt: new Date(Date.UTC(2026, 10, 19, 10, 0, n)).toISOString(), questionId: null };
}

function setup() {
	const sessionId = ref<string | null>(SESSION);
	return { sessionId, live: useLiveQa(() => sessionId.value) };
}

const ids = (questions: readonly QaQuestion[]) => questions.map((question) => question.id);

beforeEach(() => {
	api.listSessionQa.mockReset();
});

describe("useLiveQa", () => {
	test("holds nothing until it reads, then holds what the read gave", async () => {
		const { live } = setup();
		expect(live.questions.value).toEqual([]);
		expect(live.loaded.value).toBe(false);
		api.listSessionQa.mockResolvedValueOnce([asked(1), asked(2)]);

		const read = live.refetch();
		expect(live.loading.value).toBe(true);
		await read;

		expect(api.listSessionQa).toHaveBeenCalledWith(SESSION);
		expect(ids(live.questions.value)).toEqual([uuid(1), uuid(2)]);
		expect(live.loading.value).toBe(false);
		expect(live.loaded.value).toBe(true);
	});

	test("lays pushes over the list by id: one asked twice is held once, one withdrawn goes", async () => {
		const { live } = setup();
		api.listSessionQa.mockResolvedValueOnce([asked(1), asked(2)]);
		await live.refetch();

		live.takeAsked(asked(3));
		live.takeAsked(asked(3));
		live.takeWithdrawn(uuid(1));
		live.takeWithdrawn(uuid(99));

		expect(ids(live.questions.value)).toEqual([uuid(2), uuid(3)]);
	});

	test("a read begun before pushes keeps them: one asked stays, one withdrawn stays withdrawn", async () => {
		const { live } = setup();
		const reply = deferred<QaQuestion[]>();
		api.listSessionQa.mockReturnValueOnce(reply.promise);

		const read = live.refetch();
		live.takeWithdrawn(uuid(1));
		live.takeAsked(asked(3));
		reply.resolve([asked(1), asked(2)]);
		await read;

		expect(ids(live.questions.value)).toEqual([uuid(2), uuid(3)]);
	});

	test("a withdrawn question asked again by a late push stays withdrawn", async () => {
		const { live } = setup();
		api.listSessionQa.mockResolvedValueOnce([asked(1)]);
		await live.refetch();

		live.takeWithdrawn(uuid(1));
		live.takeAsked(asked(1));

		expect(live.questions.value).toEqual([]);
	});

	test("a failed read keeps what is held and gives the API's message, which the next read clears", async () => {
		const { live } = setup();
		api.listSessionQa.mockResolvedValueOnce([asked(1)]);
		await live.refetch();
		api.listSessionQa.mockRejectedValueOnce(httpError(503, { error: "Service temporarily unavailable." }));

		await live.refetch();

		expect(live.error.value).toBe("Service temporarily unavailable.");
		expect(ids(live.questions.value)).toEqual([uuid(1)]);

		api.listSessionQa.mockResolvedValueOnce([asked(1), asked(2)]);
		await live.refetch();
		expect(live.error.value).toBe("");
		expect(ids(live.questions.value)).toEqual([uuid(1), uuid(2)]);
	});

	test("only the latest read counts, and a reply for another session is dropped", async () => {
		const { sessionId, live } = setup();
		const first = deferred<QaQuestion[]>();
		api.listSessionQa.mockReturnValueOnce(first.promise).mockResolvedValueOnce([asked(2)]);

		const stale = live.refetch();
		await live.refetch();
		first.resolve([asked(1)]);
		await stale;
		expect(ids(live.questions.value)).toEqual([uuid(2)]);

		const other = deferred<QaQuestion[]>();
		api.listSessionQa.mockReturnValueOnce(other.promise);
		const read = live.refetch();
		sessionId.value = OTHER_SESSION;
		other.resolve([asked(5)]);
		await read;
		expect(ids(live.questions.value)).toEqual([uuid(2)]);
	});

	test("reset drops everything and ignores a read in flight", async () => {
		const { live } = setup();
		const reply = deferred<QaQuestion[]>();
		api.listSessionQa.mockReturnValueOnce(reply.promise);

		const read = live.refetch();
		live.reset();
		reply.resolve([asked(1)]);
		await read;
		await flushPromises();

		expect(live.questions.value).toEqual([]);
		expect(live.loading.value).toBe(false);
		expect(live.loaded.value).toBe(false);
	});
});
