import { currentQuestionResponseSchema, studentQuestionEnvelopeSchema } from "@engageed/shared";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import StudentQuestion from "../../../src/components/StudentQuestion.vue";
import { httpError } from "../../utils";
import { type MockedAxios, uuid, vuetify } from "../../questions";

// What the acceptance spec leaves out of the checking poll (ADR-013): a poll
// that fails is not shown as an error, keeps the verdict and stops.

vi.mock("mathlive", async () => (await import("../../fakeMathLive")).fakeMathLiveModule());
vi.mock("@/content/speech", () => ({ speakMathml: vi.fn(async () => null) }));

global.ResizeObserver = require("resize-observer-polyfill");

const mockedAxios = axios as unknown as MockedAxios;
const QUESTION_URL = "/api/participants/me/question";

const question = studentQuestionEnvelopeSchema.parse({ id: uuid(1), type: "io.github.m-messer.engageed.maths-expression", prompt: "Simplify x plus x.", content: {} });
const checking = {
	status: 200,
	data: currentQuestionResponseSchema.parse({
		question,
		phase: "closed",
		answer: { type: "io.github.m-messer.engageed.maths-expression", latex: "x+x" },
		feedback: { type: "io.github.m-messer.engageed.maths-expression", verdict: "checking", explanation: "", acceptedAnswers: ["2x"], checkFailed: false },
	}),
};

let wrapper: VueWrapper | undefined;

async function wait(ms: number) {
	await vi.advanceTimersByTimeAsync(ms);
	for (let round = 0; round < 5; round++) {
		await flushPromises();
	}
}

const questionGets = () => mockedAxios.get.mock.calls.filter(([url]) => url === QUESTION_URL).length;
const pageText = () => document.body.textContent?.replace(/\s+/g, " ") ?? "";

beforeEach(() => {
	document.body.innerHTML = "";
	mockedAxios.get.mockReset();
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	vi.useRealTimers();
});

test("a poll that fails shows no error, keeps \"Checking your answer\" and asks no more", async () => {
	mockedAxios.get.mockResolvedValueOnce(checking).mockRejectedValue(httpError(503, { error: "Service temporarily unavailable. Try again shortly." }, QUESTION_URL));
	wrapper = mount(StudentQuestion, {
		props: { openQuestionId: question.id, phase: "closed", answerRevealed: true, title: "Week 3 quiz", name: "Sam" },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	await wait(0);
	expect(pageText()).toContain("Checking your answer");

	await wait(2_000);
	expect(questionGets()).toBe(2);
	expect(pageText()).toContain("Checking your answer");
	expect(pageText()).not.toContain("Service temporarily unavailable");

	await wait(20_000);
	expect(questionGets()).toBe(2);
});

test("unmounting stops the polling", async () => {
	mockedAxios.get.mockResolvedValue(checking);
	wrapper = mount(StudentQuestion, {
		props: { openQuestionId: question.id, phase: "closed", answerRevealed: true, title: "Week 3 quiz", name: "Sam" },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	await wait(0);
	wrapper.unmount();
	wrapper = undefined;

	await wait(10_000);
	expect(questionGets()).toBe(1);
});
