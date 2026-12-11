import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { previewAnswer } from "../../../src/api/participants";
import type { MockedAxios } from "../../questionFixtures";

// ADR-014, the student's page: a preview that gets no reply and no error must
// not keep Send answer waiting, so the client gives up on its own after 8
// seconds, a little above the API's 5 second checker limit. A student who
// types again is not that: the caller's abort still rejects.

const mockedAxios = axios as unknown as MockedAxios;
const QUESTION_ID = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";
const PREVIEW_TIMEOUT_MS = 8000;

beforeEach(() => {
	vi.useFakeTimers();
	mockedAxios.post.mockReset();
	mockedAxios.post.mockImplementation(() => new Promise(() => {}));
});

afterEach(() => {
	vi.useRealTimers();
});

describe("previewAnswer timeout", () => {
	test("resolves unchecked when no reply comes within 8 seconds", async () => {
		const outcome = previewAnswer(QUESTION_ID, "x", new AbortController().signal);
		const settled = vi.fn();
		void outcome.then(settled);

		await vi.advanceTimersByTimeAsync(PREVIEW_TIMEOUT_MS - 1);
		expect(settled).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		await expect(outcome).resolves.toEqual({ status: "unchecked" });
	});

	test("the caller's abort still rejects as an abort, not as unchecked", async () => {
		const controller = new AbortController();
		const aborted = Object.assign(new Error("canceled"), { name: "CanceledError", code: "ERR_CANCELED", isAxiosError: true });
		mockedAxios.post.mockImplementation((_url: string, _body: unknown, config: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
			config.signal.addEventListener("abort", () => reject(aborted));
		}));

		const outcome = previewAnswer(QUESTION_ID, "x", controller.signal);
		const caught = expect(outcome).rejects.toBe(aborted);
		await vi.advanceTimersByTimeAsync(1000);
		controller.abort();

		await caught;
	});
});
