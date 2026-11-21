import type { QuestionResults } from "@engageed/shared";
import { flushPromises } from "@vue/test-utils";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ref } from "vue";
import * as sessionsApi from "../../../src/api/sessions";
import { useLiveResults } from "../../../src/realtime/liveResults";
import { uuid } from "../../questionFixtures";
import { deferred, httpError } from "../../utils";

vi.mock("../../../src/api/sessions", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/api/sessions")>();
	return { ...actual, getQuestionResults: vi.fn() };
});

const api = vi.mocked(sessionsApi);

const SESSION = uuid(900);
const OTHER_SESSION = uuid(901);
const Q1 = uuid(1);
const Q2 = uuid(2);

function results(questionId: string, version: number, responseCount = version, sessionId = SESSION): QuestionResults {
	return { sessionId, questionId, version, responseCount, type: "mcq", options: [{ optionId: uuid(11), count: responseCount }] };
}

function setup() {
	const sessionId = ref<string | null>(SESSION);
	return { sessionId, live: useLiveResults(() => sessionId.value) };
}

beforeEach(() => {
	api.getQuestionResults.mockReset();
});

describe("useLiveResults", () => {
	test("shows nothing until a question is shown; then fetches and holds its results", async () => {
		const { live } = setup();
		expect(live.questionId.value).toBeNull();
		expect(live.results.value).toBeNull();
		api.getQuestionResults.mockResolvedValueOnce(results(Q1, 2));

		live.show(Q1);
		expect(live.questionId.value).toBe(Q1);
		expect(live.loading.value).toBe(true);
		await flushPromises();

		expect(api.getQuestionResults).toHaveBeenCalledWith(SESSION, Q1);
		expect(live.results.value).toEqual(results(Q1, 2));
		expect(live.loading.value).toBe(false);
	});

	test("keeps the highest version: equal and lower ones are dropped, from pushes and replies alike", async () => {
		const { live } = setup();
		const slow = deferred<QuestionResults>();
		api.getQuestionResults.mockReturnValueOnce(slow.promise);
		live.show(Q1);

		live.take(results(Q1, 5));
		live.take(results(Q1, 4));
		live.take({ ...results(Q1, 5), responseCount: 99 });
		slow.resolve(results(Q1, 3));
		await flushPromises();

		expect(live.results.value).toEqual(results(Q1, 5));
		live.take(results(Q1, 6));
		expect(live.results.value).toEqual(results(Q1, 6));
	});

	test("ignores pushes for any question but the one shown", () => {
		const { live } = setup();
		live.take(results(Q1, 1));
		expect(live.results.value).toBeNull();

		api.getQuestionResults.mockReturnValue(new Promise(() => undefined));
		live.show(Q1);
		live.take(results(Q2, 9));
		expect(live.results.value).toBeNull();
	});

	test("showing another question drops the results held, and a late reply for the first is ignored", async () => {
		const { live } = setup();
		const first = deferred<QuestionResults>();
		api.getQuestionResults.mockReturnValueOnce(first.promise).mockResolvedValueOnce(results(Q2, 1));
		live.show(Q1);
		live.take(results(Q1, 4));

		live.show(Q2);
		expect(live.results.value).toBeNull();
		first.resolve(results(Q1, 7));
		await flushPromises();

		expect(live.questionId.value).toBe(Q2);
		expect(live.results.value).toEqual(results(Q2, 1));
	});

	test("showing the same question again keeps its results and refetches", async () => {
		const { live } = setup();
		api.getQuestionResults.mockResolvedValueOnce(results(Q1, 2)).mockResolvedValueOnce(results(Q1, 3));
		live.show(Q1);
		await flushPromises();

		live.show(Q1);
		expect(live.results.value).toEqual(results(Q1, 2));
		await flushPromises();
		expect(api.getQuestionResults).toHaveBeenCalledTimes(2);
		expect(live.results.value).toEqual(results(Q1, 3));
	});

	test("refetch asks again for the question shown, and does nothing with none", async () => {
		const { live } = setup();
		live.refetch();
		expect(api.getQuestionResults).not.toHaveBeenCalled();

		api.getQuestionResults.mockResolvedValueOnce(results(Q1, 1)).mockResolvedValueOnce(results(Q1, 4));
		live.show(Q1);
		await flushPromises();
		live.refetch();
		await flushPromises();

		expect(live.results.value).toEqual(results(Q1, 4));
	});

	test("a failed fetch shows the server's message, keeps any results held, and a later success clears it", async () => {
		const { live } = setup();
		api.getQuestionResults.mockRejectedValueOnce(httpError(503, { error: "The service is unavailable." }));
		live.show(Q1);
		await flushPromises();
		expect(live.error.value).toBe("The service is unavailable.");
		expect(live.loading.value).toBe(false);

		live.take(results(Q1, 2));
		expect(live.error.value).toBe("");

		api.getQuestionResults.mockRejectedValueOnce(httpError(503, { error: "The service is unavailable." }));
		live.refetch();
		await flushPromises();
		expect(live.error.value).toBe("The service is unavailable.");
		expect(live.results.value).toEqual(results(Q1, 2));
	});

	test("an older fetch failing after a newer one answered says nothing", async () => {
		const { live } = setup();
		let rejectFirst!: (error: unknown) => void;
		const first = new Promise<QuestionResults>((_, reject) => {
			rejectFirst = reject;
		});
		api.getQuestionResults.mockReturnValueOnce(first).mockResolvedValueOnce(results(Q1, 2));
		live.show(Q1);
		live.refetch();
		await flushPromises();

		rejectFirst(httpError(503, { error: "The service is unavailable." }));
		await flushPromises();

		expect(live.error.value).toBe("");
		expect(live.results.value).toEqual(results(Q1, 2));
	});

	test("reset forgets the question, and a reply for another session is ignored", async () => {
		const { live, sessionId } = setup();
		const slow = deferred<QuestionResults>();
		api.getQuestionResults.mockReturnValueOnce(slow.promise);
		live.show(Q1);

		sessionId.value = OTHER_SESSION;
		live.reset();
		slow.resolve(results(Q1, 3));
		await flushPromises();

		expect(live.questionId.value).toBeNull();
		expect(live.results.value).toBeNull();
		expect(live.loading.value).toBe(false);
	});
});
