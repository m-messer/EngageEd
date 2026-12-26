import { mathsExpressionAnswerSchema, mathsExpressionStudentQuestionSchema } from "@engageed/plugin-maths-expression";
import {
	type CurrentQuestionResponse,
	currentQuestionResponseSchema,
	type FeedbackVerdict,
	type QuestionPhase,
	submitResponseRequestSchema,
} from "@engageed/shared";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import StudentQuestion from "../../../src/components/StudentQuestion.vue";
import { type FakeMathfieldElement, mathFieldName, mathFields, typeMaths } from "../../fakeMathLive";
import { type MockedAxios, settle, uuid, vuetify } from "../../questions";
import { mathsOf, renderedMaths } from "../../renderedMaths";

// F12 criteria 3 and 8, the student's side of a "Maths expression" question,
// written from the acceptance criteria and the shared contract
// (`currentQuestionResponseSchema`, `submitResponseRequestSchema`) before the
// web type exists.
//
// - Criterion 3: the student answers with a maths input (MathInput) named by
//   the prompt; Send answer sends { type: "io.github.m-messer.engageed.maths-expression", latex }; an empty
//   answer is refused with the shared schema's message; a closed question
//   shows the answer read-only.
// - Criterion 8: once the answer is revealed, the shell shows the verdict
//   from the stored check ("Checking your answer" while it is pending, none
//   when it failed) and the type's feedback shows the accepted answers as
//   maths, with a "couldn't check your answer" note when the check failed.
//   While the verdict is "checking" the page asks GET
//   /api/participants/me/question again every 2 seconds, and stops once a
//   verdict lands, after about 30 seconds, or when the phase or the reveal
//   changes.
//
// StudentQuestion, the registry and the type's components are the app's
// own. axios is the global mock, behind replies parsed with the contract;
// MathLive and the speech engine are stand-ins.

vi.mock("mathlive", async () => (await import("../../fakeMathLive")).fakeMathLiveModule());
vi.mock("@/content/speech", () => ({ speakMathml: vi.fn(async () => null) }));

global.ResizeObserver = require("resize-observer-polyfill");

const mockedAxios = axios as unknown as MockedAxios;

const QUESTION_URL = "/api/participants/me/question";
const RESPONSE_URL = "/api/participants/me/response";
const POLL_MS = 2_000;

/** The prompt holds no maths, so every formula on the page comes from the type's components. */
const question = mathsExpressionStudentQuestionSchema.parse({ id: uuid(1), type: "io.github.m-messer.engageed.maths-expression", prompt: "Simplify x plus x.", content: {} });
const ACCEPTED = ["2x", "2\\cdot x"];

/** A reply as the contract has it, so a test cannot hand the page a body the API could never send. */
function reply(body: CurrentQuestionResponse) {
	return { status: 200, data: currentQuestionResponseSchema.parse(body) };
}

const open = (latex: string | null = null) => reply({ question, phase: "open", answer: latex === null ? null : { type: "io.github.m-messer.engageed.maths-expression", latex }, feedback: null });
const closed = (latex: string | null) => reply({ question, phase: "closed", answer: latex === null ? null : { type: "io.github.m-messer.engageed.maths-expression", latex }, feedback: null });

function revealed(latex: string | null, verdict: FeedbackVerdict, checkFailed = false) {
	return reply({
		question,
		phase: "closed",
		answer: latex === null ? null : { type: "io.github.m-messer.engageed.maths-expression", latex },
		feedback: { type: "io.github.m-messer.engageed.maths-expression", verdict, explanation: "", acceptedAnswers: ACCEPTED, checkFailed },
	});
}

let wrapper: VueWrapper | undefined;

async function mountQuestion(phase: QuestionPhase = "open", answerRevealed = false) {
	wrapper = mount(StudentQuestion, {
		props: { openQuestionId: question.id, phase, answerRevealed, title: "Week 3 quiz", name: "Sam" },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	await settle();
	return wrapper;
}

/** The prompt's element, by the id the shell gives it. */
const prompt = () => document.querySelector<HTMLElement>("[id^='student-question-'][id$='-prompt']");
const sendButton = () => [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Send answer");
const pageText = () => document.body.textContent?.replace(/\s+/g, " ") ?? "";
const questionGets = () => mockedAxios.get.mock.calls.filter(([url]) => url === QUESTION_URL).length;

/** Waits for MathLive to load and the answer's maths field to show. */
async function answerField(): Promise<FakeMathfieldElement> {
	await vi.waitFor(() => expect(mathFields(), "the answer's maths field").toHaveLength(1), { timeout: 5000, interval: 20 });
	return mathFields()[0];
}

/**
 * Send answer waits for the preview of what was typed (ADR-014), so the click
 * waits until the button is enabled, as a student would.
 */
async function clickSend() {
	await vi.waitFor(() => expect((sendButton() as HTMLButtonElement).disabled).toBe(false), { timeout: 5000, interval: 20 });
	sendButton()!.click();
}

beforeEach(() => {
	document.body.innerHTML = "";
	mockedAxios.get.mockReset();
	mockedAxios.post.mockReset();
	mockedAxios.post.mockResolvedValue({ status: 200, data: { status: "read", latex: "x" } });
	mockedAxios.put.mockReset();
	mockedAxios.get.mockResolvedValue(open());
	mockedAxios.put.mockImplementation(async (_url: string, body: { answer: unknown }) => ({
		status: 200,
		data: { answer: body.answer, updatedAt: "2026-11-28T10:00:01.000Z" },
	}));
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	vi.useRealTimers();
});

describe("criterion 3: a student answers a maths expression question", () => {
	test("the answer is a maths input named by the question's prompt", async () => {
		await mountQuestion();

		const field = await answerField();
		expect(field.getAttribute("aria-labelledby")?.split(/\s+/)).toContain(prompt()!.id);
		expect(mathFieldName(field)).toBe("Simplify x plus x.");
		expect(field.readOnly).toBe(false);
	});

	test("Send answer sends the LaTeX typed as { type: \"mathsExpression\", latex }", async () => {
		await mountQuestion();

		typeMaths(await answerField(), "x+x");
		await settle();
		await clickSend();
		await settle();

		expect(mockedAxios.put).toHaveBeenCalledTimes(1);
		const [url, body] = mockedAxios.put.mock.calls[0];
		expect(url).toBe(RESPONSE_URL);
		expect(body).toStrictEqual({ questionId: question.id, answer: { type: "io.github.m-messer.engageed.maths-expression", latex: "x+x" } });
		expect(pageText()).toContain("Answer sent.");
	});

	test("an empty answer is refused with the shared schema's message, and nothing is sent", async () => {
		await mountQuestion();
		await answerField();

		await clickSend();
		await settle();

		expect(mockedAxios.put).not.toHaveBeenCalled();
		// The shared request schema is an envelope (ADR-015), so the message for
		// the answer's own part comes from the plugin's answer schema.
		const message = mathsExpressionAnswerSchema.safeParse({ type: "io.github.m-messer.engageed.maths-expression", latex: "" }).error?.issues[0]?.message;
		expect(message).toBe("You must enter an answer.");
		expect(pageText()).toContain(message);
	});

	test("an answer already sent shows in the maths input when the question loads", async () => {
		mockedAxios.get.mockResolvedValue(open("x+x"));
		await mountQuestion();

		expect((await answerField()).value).toBe("x+x");
	});

	test("a closed question shows the answer sent, read-only, with no Send answer", async () => {
		mockedAxios.get.mockResolvedValue(closed("x+x"));
		await mountQuestion("closed");

		const field = await answerField();
		expect(field.value).toBe("x+x");
		expect(field.readOnly).toBe(true);
		expect(sendButton()).toBeUndefined();
	});
});

describe("criterion 8: feedback on a revealed maths expression question", () => {
	test("a correct answer shows \"Correct\" and the accepted answers as maths", async () => {
		mockedAxios.get.mockResolvedValue(revealed("x+x", "correct"));
		await mountQuestion("closed", true);
		await answerField();

		expect(pageText()).toContain("Correct");
		expect(pageText()).not.toContain("Incorrect");
		expect(pageText()).toMatch(/Accepted answers?/);
		await vi.waitFor(() => expect(renderedMaths()).toEqual(expect.arrayContaining(mathsOf(...ACCEPTED))), { timeout: 5000, interval: 20 });
	});

	test("an incorrect answer shows \"Incorrect\" and the accepted answers as maths", async () => {
		mockedAxios.get.mockResolvedValue(revealed("3x", "incorrect"));
		await mountQuestion("closed", true);
		await answerField();

		expect(pageText()).toContain("Incorrect");
		await vi.waitFor(() => expect(renderedMaths()).toEqual(expect.arrayContaining(mathsOf(...ACCEPTED))), { timeout: 5000, interval: 20 });
	});

	test("a check that failed shows no verdict, a \"couldn't check your answer\" note and the accepted answers", async () => {
		mockedAxios.get.mockResolvedValue(revealed("x+x", "ungraded", true));
		await mountQuestion("closed", true);
		await answerField();

		expect(pageText()).toMatch(/couldn't check your answer/i);
		for (const verdict of ["Correct", "Incorrect", "Checking your answer"]) {
			expect(pageText()).not.toMatch(new RegExp(`(^|[^A-Za-z])${verdict}([^A-Za-z]|$)`));
		}
		await vi.waitFor(() => expect(renderedMaths()).toEqual(expect.arrayContaining(mathsOf(...ACCEPTED))), { timeout: 5000, interval: 20 });
	});

	test("a check that did not fail has no \"couldn't check\" note", async () => {
		mockedAxios.get.mockResolvedValue(revealed("3x", "incorrect"));
		await mountQuestion("closed", true);
		await answerField();

		expect(pageText()).toMatch(/Accepted answers?/);
		expect(pageText()).not.toMatch(/couldn't check/i);
	});
});

describe("criterion 8: the page polls while the answer is being checked", () => {
	/**
	 * Fake timers for the page's own timers only: promises and the
	 * setImmediate that flushPromises waits on stay real, so lazy components
	 * and replies still arrive.
	 */
	function fakeClock() {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
	}

	/** Lets replies and renders through, then moves the clock on. */
	async function wait(ms: number) {
		await vi.advanceTimersByTimeAsync(ms);
		for (let round = 0; round < 5; round++) {
			await flushPromises();
		}
	}

	async function mountRevealed() {
		wrapper = mount(StudentQuestion, {
			props: { openQuestionId: question.id, phase: "closed", answerRevealed: true, title: "Week 3 quiz", name: "Sam" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
		await wait(0);
		await vi.waitFor(() => expect(mathFields()).toHaveLength(1), { timeout: 5000, interval: 20 });
	}

	test("shows \"Checking your answer\", asks again every 2 seconds, and stops once a verdict lands", async () => {
		fakeClock();
		mockedAxios.get.mockResolvedValue(revealed("x+x", "checking"));
		await mountRevealed();
		expect(pageText()).toContain("Checking your answer");
		expect(questionGets()).toBe(1);

		await wait(POLL_MS);
		expect(questionGets()).toBe(2);
		await wait(POLL_MS);
		expect(questionGets()).toBe(3);

		mockedAxios.get.mockResolvedValue(revealed("x+x", "correct"));
		await wait(POLL_MS);
		expect(questionGets()).toBe(4);
		expect(pageText()).toContain("Correct");
		expect(pageText()).not.toContain("Checking your answer");
		await vi.waitFor(() => expect(renderedMaths()).toEqual(expect.arrayContaining(mathsOf(...ACCEPTED))), { timeout: 5000, interval: 20 });

		await wait(POLL_MS * 10);
		expect(questionGets()).toBe(4);
	});

	test("stops after about 30 seconds when the check never lands", async () => {
		fakeClock();
		mockedAxios.get.mockResolvedValue(revealed("x+x", "checking"));
		await mountRevealed();
		expect(pageText()).toContain("Checking your answer");

		await wait(40_000);
		const afterForty = questionGets();
		expect(afterForty, "about 15 polls in 30 seconds, after the first load").toBeGreaterThanOrEqual(13);
		expect(afterForty).toBeLessThanOrEqual(17);

		await wait(60_000);
		expect(questionGets()).toBe(afterForty);
	});

	test("does not poll when the verdict is already known", async () => {
		fakeClock();
		mockedAxios.get.mockResolvedValue(revealed("x+x", "incorrect"));
		await mountRevealed();
		expect(pageText()).toContain("Incorrect");

		await wait(POLL_MS * 10);
		expect(questionGets()).toBe(1);
	});

	test("stops polling when the answer is hidden again", async () => {
		fakeClock();
		mockedAxios.get.mockResolvedValue(revealed("x+x", "checking"));
		await mountRevealed();
		expect(pageText()).toContain("Checking your answer");
		await wait(POLL_MS);
		expect(questionGets()).toBe(2);

		mockedAxios.get.mockResolvedValue(closed("x+x"));
		await wrapper!.setProps({ answerRevealed: false });
		await wait(0);
		const afterHide = questionGets();
		expect(afterHide, "the hide refetches once").toBe(3);

		await wait(POLL_MS * 10);
		expect(questionGets()).toBe(afterHide);
		expect(pageText()).not.toContain("Checking your answer");
	});

	test("stops polling when the question reopens", async () => {
		fakeClock();
		mockedAxios.get.mockResolvedValue(revealed("x+x", "checking"));
		await mountRevealed();
		expect(pageText()).toContain("Checking your answer");

		mockedAxios.get.mockResolvedValue(open("x+x"));
		await wrapper!.setProps({ phase: "open", answerRevealed: false });
		await wait(0);
		const afterReopen = questionGets();
		expect(afterReopen, "the reopen refetches once").toBe(2);

		await wait(POLL_MS * 10);
		expect(questionGets()).toBe(afterReopen);
		expect(sendButton()).toBeDefined();
	});
});
