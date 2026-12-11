import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import MathInput from "../../../src/components/MathInput.vue";
import MathsAnswer from "../../../src/components/MathsAnswer.vue";
import type { MockedAxios } from "../../questionFixtures";
import { mathsOf, renderedMaths } from "../../renderedMaths";
import { httpError, networkError } from "../../utils";

// ADR-014, the student's page: MathsAnswer, shared by both maths types, asks
// the API how the checker reads what has been typed, 600 ms after the LaTeX
// last changed, and shows the answer in a polite live region below the input.
// It tells its parent through `update:blocked` whether Send must wait. MathLive
// never loads here, so the input's placeholder stands in; axios is the global
// mock, so the real `previewAnswer` runs. Written from the contract before the
// component has a `questionId` prop, the region or the emit.

vi.mock("@/content/mathlive", () => ({ loadMathLive: vi.fn(() => new Promise<void>(() => {})) }));
vi.mock("@/content/speech", () => ({ speakMathml: vi.fn(async () => null) }));

const mockedAxios = axios as unknown as MockedAxios;

const vuetify = createVuetify({ components, directives });

const PREVIEW_URL = "/api/participants/me/preview";
const DEBOUNCE_MS = 600;
const QUESTION_ID = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";
const CHECKING = "Checking how we read your answer…";
const READ_AS = "We read your answer as";
const UNREADABLE = "We can't read this as maths yet. Check for a missing number, bracket or symbol.";
const UNCHECKED = "We couldn't check how we read your answer. You can still send it.";

let wrapper: VueWrapper | undefined;

/** One preview request the component made, held until the test answers it. */
interface PendingPreview {
	body: { questionId: string, latex: string }
	signal: AbortSignal
	respond(data: unknown): void
	fail(error: unknown): void
}

let pending: PendingPreview[] = [];

/** Answers the nth preview request, failing the test with a clear message when it was never made. */
function reply(index: number, data: unknown) {
	expect(pending[index], `preview request ${index + 1} was made`).toBeDefined();
	pending[index].respond(data);
}

/** Makes the nth preview request fail. */
function refuse(index: number, error: unknown) {
	expect(pending[index], `preview request ${index + 1} was made`).toBeDefined();
	pending[index].fail(error);
}

/** Every preview request is held, so a test decides when and how each is answered. */
function holdPreviews() {
	pending = [];
	mockedAxios.post.mockImplementation((url: string, body: PendingPreview["body"], config: { signal: AbortSignal }) => {
		expect(url).toBe(PREVIEW_URL);
		return new Promise((resolve, reject) => {
			pending.push({
				body,
				signal: config.signal,
				respond: (data) => resolve({ status: 200, data }),
				fail: reject,
			});
		});
	});
}

function mountAnswer(latex = "", props: Record<string, unknown> = {}) {
	wrapper = mount(MathsAnswer, {
		props: {
			answerType: "someMathsType",
			questionId: QUESTION_ID,
			idPrefix: "q",
			modelValue: { type: "someMathsType", latex },
			"onUpdate:modelValue": (value: { type: string, latex: string }) => wrapper!.setProps({ modelValue: value }),
			...props,
		},
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	return wrapper;
}

/** Types into the maths input, as MathLive reports each change. */
async function type(latex: string) {
	await wrapper!.findComponent(MathInput).vm.$emit("update:modelValue", latex);
	await vi.advanceTimersByTimeAsync(0);
}

/** Moves the clock on, letting every promise it releases settle. */
const wait = (milliseconds: number) => vi.advanceTimersByTimeAsync(milliseconds);

/** The polite live regions the answer shows below the input, not counting the input's own. */
function regions(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("[aria-live=polite]")].filter((region) => !region.closest(".maths-input"));
}

const regionText = () => regions().map((region) => region.textContent?.replace(/\s+/g, " ").trim() ?? "").join(" ");

/** The last value of `update:blocked`, false when it has not been emitted. */
function blocked(): boolean {
	const emitted = wrapper!.emitted("update:blocked");
	return emitted ? (emitted[emitted.length - 1][0] as boolean) : false;
}

beforeEach(() => {
	vi.useFakeTimers();
	document.body.innerHTML = "";
	mockedAxios.post.mockReset();
	holdPreviews();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	vi.useRealTimers();
});

describe("MathsAnswer preview: when it asks", () => {
	test("asks 600 ms after the LaTeX last changed, with the question and the LaTeX as typed", async () => {
		mountAnswer();

		await type("x+");
		await wait(DEBOUNCE_MS - 1);
		expect(mockedAxios.post).not.toHaveBeenCalled();

		await wait(1);

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		const [url, body, config] = mockedAxios.post.mock.calls[0];
		expect(url).toBe(PREVIEW_URL);
		expect(body).toStrictEqual({ questionId: QUESTION_ID, latex: "x+" });
		expect(config.headers["Content-Type"]).toBe("application/json");
	});

	test("typing again restarts the wait, so a burst of typing asks once, for what was typed last", async () => {
		mountAnswer();

		await type("x");
		await wait(400);
		await type("x+");
		await wait(400);
		await type("x+1");
		await wait(DEBOUNCE_MS - 1);
		expect(mockedAxios.post).not.toHaveBeenCalled();
		await wait(1);

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		expect(pending[0].body.latex).toBe("x+1");
	});

	test("never asks about empty or blank LaTeX", async () => {
		mountAnswer("");

		await wait(DEBOUNCE_MS * 2);
		await type("   ");
		await wait(DEBOUNCE_MS * 2);
		await type("");
		await wait(DEBOUNCE_MS * 2);

		expect(mockedAxios.post).not.toHaveBeenCalled();
	});

	test("asks once for an answer restored from the server, and not again while it stays the same", async () => {
		mountAnswer("x+1");

		await wait(DEBOUNCE_MS);
		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
		expect(pending[0].body).toStrictEqual({ questionId: QUESTION_ID, latex: "x+1" });
		reply(0, { status: "read", latex: "x+1" });
		await wait(DEBOUNCE_MS * 5);

		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
	});

	test("asks again when the LaTeX changes after an answer", async () => {
		mountAnswer("x+1");
		await wait(DEBOUNCE_MS);
		reply(0, { status: "read", latex: "x+1" });
		await wait(0);

		await type("x+2");
		await wait(DEBOUNCE_MS);

		expect(mockedAxios.post).toHaveBeenCalledTimes(2);
		expect(pending[1].body.latex).toBe("x+2");
	});

	test("aborts the request in flight for older LaTeX when the LaTeX changes, and not the new one", async () => {
		mountAnswer();
		await type("x+");
		await wait(DEBOUNCE_MS);
		expect(pending).toHaveLength(1);
		expect(pending[0].signal.aborted).toBe(false);

		await type("x+1");

		expect(pending[0].signal.aborted).toBe(true);
		await wait(DEBOUNCE_MS);
		expect(pending).toHaveLength(2);
		expect(pending[1].signal.aborted).toBe(false);
	});

	test("clearing the answer while a request is in flight aborts it and asks nothing more", async () => {
		mountAnswer();
		await type("x+");
		await wait(DEBOUNCE_MS);

		await type("");
		await wait(DEBOUNCE_MS * 2);

		expect(pending[0].signal.aborted).toBe(true);
		expect(mockedAxios.post).toHaveBeenCalledTimes(1);
	});

	test("never asks while it is read-only, as when the question has closed", async () => {
		mountAnswer("x+1", { disabled: true });

		await wait(DEBOUNCE_MS * 2);

		expect(mockedAxios.post).not.toHaveBeenCalled();
	});
});

describe("MathsAnswer preview: what it shows", () => {
	test("has a polite live region below the input before anything is typed, saying nothing", () => {
		mountAnswer();

		expect(regions().length).toBeGreaterThan(0);
		expect(regionText()).toBe("");
		const input = document.querySelector(".maths-input")!;
		expect(input.compareDocumentPosition(regions()[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	test("says it is checking while the request is in flight", async () => {
		mountAnswer();
		await type("2xy");
		await wait(DEBOUNCE_MS);

		expect(regionText()).toContain(CHECKING);
	});

	test("shows how the checker read the answer, as maths, after the words", async () => {
		mountAnswer();
		await type("2xy");
		await wait(DEBOUNCE_MS);

		reply(0, { status: "read", latex: "2\\cdot x\\cdot y" });
		await wait(0);

		expect(regionText()).toContain(READ_AS);
		expect(regionText()).not.toContain(CHECKING);
		await vi.waitFor(() => expect(renderedMaths(regions()[0])).toEqual(mathsOf("2\\cdot x\\cdot y")), { timeout: 5000, interval: 20 });
		const region = regions()[0];
		expect(region.textContent!.indexOf(READ_AS)).toBeLessThan(region.textContent!.indexOf("2"));
	});

	test("shows the reason an answer is unreadable with an icon, not by colour alone", async () => {
		mountAnswer();
		await type("x^");
		await wait(DEBOUNCE_MS);

		reply(0, { status: "unreadable", reason: UNREADABLE });
		await wait(0);

		expect(regionText()).toContain(UNREADABLE);
		expect(regionText()).not.toContain(CHECKING);
		expect(regions()[0].querySelector(".v-icon"), "an icon beside the reason").not.toBeNull();
	});

	test("says the answer could not be checked and can still be sent", async () => {
		mountAnswer();
		await type("x");
		await wait(DEBOUNCE_MS);

		reply(0, { status: "unchecked" });
		await wait(0);

		expect(regionText()).toContain(UNCHECKED);
		expect(regionText()).not.toContain(CHECKING);
	});

	test("says it could not check when the API refuses with a 429, a 503 or a network failure", async () => {
		mockedAxios.post.mockRejectedValueOnce(httpError(429, { error: "Too many." }, PREVIEW_URL));
		mountAnswer();
		await type("x");
		await wait(DEBOUNCE_MS);
		expect(regionText()).toContain(UNCHECKED);

		mockedAxios.post.mockRejectedValueOnce(httpError(503, { error: "Unavailable." }, PREVIEW_URL));
		await type("x+1");
		await wait(DEBOUNCE_MS);
		expect(regionText()).toContain(UNCHECKED);

		mockedAxios.post.mockRejectedValueOnce(networkError(PREVIEW_URL));
		await type("x+2");
		await wait(DEBOUNCE_MS);
		expect(regionText()).toContain(UNCHECKED);
	});

	test("never shows the reading of older LaTeX, even when its reply arrives after the newer one's", async () => {
		mountAnswer();
		await type("x+1");
		await wait(DEBOUNCE_MS);
		await type("x+2");
		await wait(DEBOUNCE_MS);
		expect(pending).toHaveLength(2);

		reply(1, { status: "read", latex: "x+2" });
		await wait(0);
		reply(0, { status: "unreadable", reason: UNREADABLE });
		await wait(0);

		expect(regionText()).toContain(READ_AS);
		expect(regionText()).not.toContain(UNREADABLE);
		await vi.waitFor(() => expect(renderedMaths(regions()[0])).toEqual(mathsOf("x+2")), { timeout: 5000, interval: 20 });
	});

	test("never shows the reading of older LaTeX when the newer one's reply has not come", async () => {
		mountAnswer();
		await type("x+1");
		await wait(DEBOUNCE_MS);
		await type("x+2");
		await wait(DEBOUNCE_MS);

		reply(0, { status: "read", latex: "x+1" });
		await wait(0);

		expect(regionText()).not.toContain(READ_AS);
		expect(regionText()).toContain(CHECKING);
	});

	test("an aborted request is not an outage: it adds nothing to the region", async () => {
		mountAnswer();
		await type("x+1");
		await wait(DEBOUNCE_MS);
		await type("x+2");
		await wait(DEBOUNCE_MS);

		refuse(0, Object.assign(new Error("canceled"), { name: "CanceledError", code: "ERR_CANCELED", isAxiosError: true }));
		await wait(0);

		expect(regionText()).toContain(CHECKING);
		expect(regionText()).not.toContain(UNCHECKED);
	});

	test("clearing the answer empties the region", async () => {
		mountAnswer();
		await type("x+1");
		await wait(DEBOUNCE_MS);
		reply(0, { status: "unreadable", reason: UNREADABLE });
		await wait(0);

		await type("");

		expect(regionText()).toBe("");
	});
});

describe("MathsAnswer preview: update:blocked", () => {
	test("is not blocked with nothing typed", async () => {
		mountAnswer();

		await wait(DEBOUNCE_MS);

		expect(blocked()).toBe(false);
	});

	test("is blocked from the moment something is typed, through the wait and the request, until it is read", async () => {
		mountAnswer();

		await type("2xy");
		expect(blocked(), "during the debounce").toBe(true);
		await wait(DEBOUNCE_MS);
		expect(blocked(), "while the request is in flight").toBe(true);

		reply(0, { status: "read", latex: "2\\cdot x\\cdot y" });
		await wait(0);

		expect(blocked()).toBe(false);
	});

	test("stays blocked while the preview says unreadable, and is released once a later preview reads", async () => {
		mountAnswer();
		await type("x^");
		await wait(DEBOUNCE_MS);
		reply(0, { status: "unreadable", reason: UNREADABLE });
		await wait(0);
		expect(blocked()).toBe(true);

		await type("x^2");
		expect(blocked(), "blocked again while the corrected answer is pending").toBe(true);
		await wait(DEBOUNCE_MS);
		reply(1, { status: "read", latex: "x^2" });
		await wait(0);

		expect(blocked()).toBe(false);
	});

	test("is released when the preview is unchecked", async () => {
		mountAnswer();
		await type("x");
		await wait(DEBOUNCE_MS);
		reply(0, { status: "unchecked" });
		await wait(0);

		expect(blocked()).toBe(false);
	});

	test("is released when the request fails with a 503", async () => {
		mountAnswer();
		await type("x");
		await wait(DEBOUNCE_MS);
		refuse(0, httpError(503, { error: "Unavailable." }, PREVIEW_URL));
		await wait(0);

		expect(blocked()).toBe(false);
	});

	test("is released when the answer is cleared, whatever was pending", async () => {
		mountAnswer();
		await type("x^");
		await wait(DEBOUNCE_MS);
		reply(0, { status: "unreadable", reason: UNREADABLE });
		await wait(0);
		expect(blocked()).toBe(true);

		await type("");

		expect(blocked()).toBe(false);
	});

	test("an answer restored from the server is blocked until its preview lands", async () => {
		mountAnswer("x+1");
		expect(blocked()).toBe(true);
		await wait(DEBOUNCE_MS);
		expect(blocked()).toBe(true);

		reply(0, { status: "read", latex: "x+1" });
		await wait(0);

		expect(blocked()).toBe(false);
	});

	test("an older reply never releases or blocks the answer on screen", async () => {
		mountAnswer();
		await type("x^");
		await wait(DEBOUNCE_MS);
		await type("x^2");
		await wait(DEBOUNCE_MS);

		reply(0, { status: "read", latex: "x^" });
		await wait(0);

		expect(blocked()).toBe(true);
	});

	test("a read-only answer is never blocked", async () => {
		mountAnswer("x+1", { disabled: true });

		await wait(DEBOUNCE_MS);

		expect(blocked()).toBe(false);
	});
});
