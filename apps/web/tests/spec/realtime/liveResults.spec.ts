import type { QuestionResultsEnvelope as QuestionResults, QuestionResultsResponse } from "@engageed/shared";
import { flushPromises } from "@vue/test-utils";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ref } from "vue";
import * as sessionsApi from "../../../src/api/sessions";
import { useLiveResults } from "../../../src/realtime/liveResults";
import { mcqQuestion, uuid } from "../../questionFixtures";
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
	return { sessionId, questionId, version, responseCount, type: "io.github.m-messer.engageed.mcq", options: [{ optionId: uuid(11), count: responseCount }] };
}

/** A GET results reply: the results with the question as the session showed it, here with this prompt. */
function reply(questionId: string, version: number, prompt = "As the session showed it"): QuestionResultsResponse {
	return { results: results(questionId, version), question: mcqQuestion(1, { id: questionId, prompt }) };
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
		api.getQuestionResults.mockResolvedValueOnce(reply(Q1, 2));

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
		const slow = deferred<QuestionResultsResponse>();
		api.getQuestionResults.mockReturnValueOnce(slow.promise);
		live.show(Q1);

		live.take(results(Q1, 5));
		live.take(results(Q1, 4));
		live.take({ ...results(Q1, 5), responseCount: 99 });
		slow.resolve(reply(Q1, 3));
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
		const first = deferred<QuestionResultsResponse>();
		api.getQuestionResults.mockReturnValueOnce(first.promise).mockResolvedValueOnce(reply(Q2, 1));
		live.show(Q1);
		live.take(results(Q1, 4));

		live.show(Q2);
		expect(live.results.value).toBeNull();
		first.resolve(reply(Q1, 7));
		await flushPromises();

		expect(live.questionId.value).toBe(Q2);
		expect(live.results.value).toEqual(results(Q2, 1));
	});

	test("showing the same question again keeps its results and refetches", async () => {
		const { live } = setup();
		api.getQuestionResults.mockResolvedValueOnce(reply(Q1, 2)).mockResolvedValueOnce(reply(Q1, 3));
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

		api.getQuestionResults.mockResolvedValueOnce(reply(Q1, 1)).mockResolvedValueOnce(reply(Q1, 4));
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
		const first = new Promise<QuestionResultsResponse>((_, reject) => {
			rejectFirst = reject;
		});
		api.getQuestionResults.mockReturnValueOnce(first).mockResolvedValueOnce(reply(Q1, 2));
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
		const slow = deferred<QuestionResultsResponse>();
		api.getQuestionResults.mockReturnValueOnce(slow.promise);
		live.show(Q1);

		sessionId.value = OTHER_SESSION;
		live.reset();
		slow.resolve(reply(Q1, 3));
		await flushPromises();

		expect(live.questionId.value).toBeNull();
		expect(live.results.value).toBeNull();
		expect(live.loading.value).toBe(false);
	});

	test("holds the question its reply came with; a push changes the counts, not the question", async () => {
		const { live } = setup();
		expect(live.question.value).toBeNull();
		api.getQuestionResults.mockResolvedValueOnce(reply(Q1, 2, "Which planet is largest?"));
		live.show(Q1);
		await flushPromises();
		expect(live.question.value?.prompt).toBe("Which planet is largest?");

		live.take(results(Q1, 3));
		expect(live.results.value).toEqual(results(Q1, 3));
		expect(live.question.value?.prompt).toBe("Which planet is largest?");
	});

	test("the latest reply's question replaces the one held, even when its counts are not newer", async () => {
		const { live } = setup();
		api.getQuestionResults.mockResolvedValueOnce(reply(Q1, 2, "Before the reopen")).mockResolvedValueOnce(reply(Q1, 2, "After the reopen"));
		live.show(Q1);
		await flushPromises();

		live.show(Q1);
		await flushPromises();
		expect(live.question.value?.prompt).toBe("After the reopen");
	});

	test("an older reply answering after a newer one keeps the newer one's question", async () => {
		const { live } = setup();
		const first = deferred<QuestionResultsResponse>();
		api.getQuestionResults.mockReturnValueOnce(first.promise).mockResolvedValueOnce(reply(Q1, 2, "Newer"));
		live.show(Q1);
		live.refetch();
		await flushPromises();

		first.resolve(reply(Q1, 1, "Older"));
		await flushPromises();
		expect(live.question.value?.prompt).toBe("Newer");
	});

	test("an older reply answering first gives a question until the newer one answers", async () => {
		const { live } = setup();
		const second = deferred<QuestionResultsResponse>();
		api.getQuestionResults.mockResolvedValueOnce(reply(Q1, 1, "Older")).mockReturnValueOnce(second.promise);
		live.show(Q1);
		live.refetch();
		await flushPromises();
		expect(live.question.value?.prompt).toBe("Older");

		second.resolve(reply(Q1, 2, "Newer"));
		await flushPromises();
		expect(live.question.value?.prompt).toBe("Newer");
	});

	test("showing another question, or reset, drops the question held, and a late reply for the first is ignored", async () => {
		const { live } = setup();
		const late = deferred<QuestionResultsResponse>();
		api.getQuestionResults.mockResolvedValueOnce(reply(Q1, 1, "First")).mockReturnValueOnce(late.promise).mockReturnValueOnce(new Promise(() => undefined));
		live.show(Q1);
		await flushPromises();
		live.refetch();

		live.show(Q2);
		expect(live.question.value).toBeNull();
		late.resolve(reply(Q1, 2, "Late"));
		await flushPromises();
		expect(live.question.value).toBeNull();

		api.getQuestionResults.mockResolvedValueOnce(reply(Q2, 1, "Second"));
		live.refetch();
		await flushPromises();
		expect(live.question.value?.prompt).toBe("Second");
		live.reset();
		expect(live.question.value).toBeNull();
	});
});
