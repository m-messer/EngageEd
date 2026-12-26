import { stackAnswerSchema, stackStudentQuestionSchema } from "@engageed/plugin-stack";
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

// F12, the student's side of a "STACK question", written from the acceptance
// criteria and the shared contract (`currentQuestionResponseSchema`,
// `submitResponseRequestSchema`) before the web type exists, on the model of
// maths-expression-student.spec.ts.
//
// - The student answers with a maths input (MathInput) named by the prompt;
//   Send answer sends { type: "io.github.m-messer.engageed.stack", latex }; an empty answer is refused
//   with the shared schema's message; a closed question shows the answer
//   read-only.
// - Once the answer is revealed, the shell shows the verdict from the stored
//   check ("Checking your answer" while it is pending, none when it failed),
//   and the type's feedback shows the teacher answer as maths under the same
//   "Accepted answer" heading as a maths expression question (the contract
//   sends it as the one accepted answer), with a "couldn't check your
//   answer" note when the check failed. The answer test is never shown to a
//   student. While the verdict is "checking" the page asks again every 2
//   seconds and stops once a verdict lands.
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
const question = stackStudentQuestionSchema.parse({ id: uuid(1), type: "io.github.m-messer.engageed.stack", prompt: "Write two x plus one.", content: {} });
const TEACHER_ANSWER = "2x+1";

/** The instructor-facing names of the answer tests, and STACK's own, none of which a student sees. */
const ANSWER_TEST_NAMES = ["Equivalent", "Equal up to order", "Factorised", "Expanded", "AlgEquiv", "EqualComAss", "FacForm", "answer test"];

/** A reply as the contract has it, so a test cannot hand the page a body the API could never send. */
function reply(body: CurrentQuestionResponse) {
	return { status: 200, data: currentQuestionResponseSchema.parse(body) };
}

const answerOf = (latex: string | null) => (latex === null ? null : { type: "io.github.m-messer.engageed.stack" as const, latex });
const open = (latex: string | null = null) => reply({ question, phase: "open", answer: answerOf(latex), feedback: null });
const closed = (latex: string | null) => reply({ question, phase: "closed", answer: answerOf(latex), feedback: null });

function revealed(latex: string | null, verdict: FeedbackVerdict, checkFailed = false) {
	return reply({
		question,
		phase: "closed",
		answer: answerOf(latex),
		feedback: { type: "io.github.m-messer.engageed.stack", verdict, explanation: "", acceptedAnswers: [TEACHER_ANSWER], checkFailed },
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

/** The accessible name of the list of accepted answers in the feedback. */
function acceptedListName(): string {
	const lists = [...document.querySelectorAll("ul, ol")].filter((list) => list.hasAttribute("aria-labelledby"));
	const names = lists.map((list) => document.getElementById(list.getAttribute("aria-labelledby") ?? "")?.textContent?.trim() ?? "");
	return names.find((name) => /accepted answer/i.test(name)) ?? "";
}

function expectNoAnswerTestShown() {
	for (const name of ANSWER_TEST_NAMES) {
		expect(pageText(), `the student sees "${name}"`).not.toMatch(new RegExp(`(^|[^A-Za-z])${name}([^A-Za-z]|$)`, "i"));
	}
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

describe("a student answers a STACK question", () => {
	test("the answer is a maths input named by the question's prompt", async () => {
		await mountQuestion();

		const field = await answerField();
		expect(field.getAttribute("aria-labelledby")?.split(/\s+/)).toContain(prompt()!.id);
		expect(mathFieldName(field)).toBe("Write two x plus one.");
		expect(field.readOnly).toBe(false);
		expectNoAnswerTestShown();
	});

	test("Send answer sends the LaTeX typed as { type: \"stack\", latex }", async () => {
		await mountQuestion();

		typeMaths(await answerField(), "1+2x");
		await settle();
		await clickSend();
		await settle();

		expect(mockedAxios.put).toHaveBeenCalledTimes(1);
		const [url, body] = mockedAxios.put.mock.calls[0];
		expect(url).toBe(RESPONSE_URL);
		expect(body).toStrictEqual({ questionId: question.id, answer: { type: "io.github.m-messer.engageed.stack", latex: "1+2x" } });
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
		const message = stackAnswerSchema.safeParse({ type: "io.github.m-messer.engageed.stack", latex: "" }).error?.issues[0]?.message;
		expect(message).toBe("You must enter an answer.");
		expect(pageText()).toContain(message);
	});

	test("a second Send answer sends the changed answer in place of the first", async () => {
		await mountQuestion();
		const field = await answerField();

		typeMaths(field, "2x");
		await settle();
		await clickSend();
		await settle();
		typeMaths(field, "2x+1");
		await settle();
		await clickSend();
		await settle();

		expect(mockedAxios.put.mock.calls.map(([, body]) => (body as { answer: unknown }).answer)).toStrictEqual([
			{ type: "io.github.m-messer.engageed.stack", latex: "2x" },
			{ type: "io.github.m-messer.engageed.stack", latex: "2x+1" },
		]);
	});

	test("an answer already sent shows in the maths input when the question loads", async () => {
		mockedAxios.get.mockResolvedValue(open("1+2x"));
		await mountQuestion();

		expect((await answerField()).value).toBe("1+2x");
	});

	test("a closed question shows the answer sent, read-only, with no Send answer", async () => {
		mockedAxios.get.mockResolvedValue(closed("1+2x"));
		await mountQuestion("closed");

		const field = await answerField();
		expect(field.value).toBe("1+2x");
		expect(field.readOnly).toBe(true);
		expect(sendButton()).toBeUndefined();
	});
});

describe("feedback on a revealed STACK question", () => {
	test("a correct answer shows \"Correct\" and the teacher answer as maths, headed \"Accepted answer\"", async () => {
		mockedAxios.get.mockResolvedValue(revealed("1+2x", "correct"));
		await mountQuestion("closed", true);
		await answerField();

		expect(pageText()).toContain("Correct");
		expect(pageText()).not.toContain("Incorrect");
		await vi.waitFor(() => expect(renderedMaths()).toEqual(expect.arrayContaining(mathsOf(TEACHER_ANSWER))), { timeout: 5000, interval: 20 });
		expect(acceptedListName()).toBe("Accepted answer");
		expectNoAnswerTestShown();
	});

	test("an incorrect answer shows \"Incorrect\" and the teacher answer as maths", async () => {
		mockedAxios.get.mockResolvedValue(revealed("x+x+1", "incorrect"));
		await mountQuestion("closed", true);
		await answerField();

		expect(pageText()).toContain("Incorrect");
		await vi.waitFor(() => expect(renderedMaths()).toEqual(expect.arrayContaining(mathsOf(TEACHER_ANSWER))), { timeout: 5000, interval: 20 });
		expect(pageText()).not.toMatch(/couldn't check/i);
		expectNoAnswerTestShown();
	});

	test("a check that failed shows no verdict, a \"couldn't check your answer\" note and the teacher answer", async () => {
		mockedAxios.get.mockResolvedValue(revealed("x=1", "ungraded", true));
		await mountQuestion("closed", true);
		await answerField();

		expect(pageText()).toMatch(/couldn't check your answer/i);
		for (const verdict of ["Correct", "Incorrect", "Checking your answer"]) {
			expect(pageText()).not.toMatch(new RegExp(`(^|[^A-Za-z])${verdict}([^A-Za-z]|$)`));
		}
		await vi.waitFor(() => expect(renderedMaths()).toEqual(expect.arrayContaining(mathsOf(TEACHER_ANSWER))), { timeout: 5000, interval: 20 });
	});

	test("an unanswered question shows the teacher answer, with no \"couldn't check\" note", async () => {
		mockedAxios.get.mockResolvedValue(revealed(null, "unanswered"));
		await mountQuestion("closed", true);

		await vi.waitFor(() => expect(renderedMaths()).toEqual(expect.arrayContaining(mathsOf(TEACHER_ANSWER))), { timeout: 5000, interval: 20 });
		expect(pageText()).not.toMatch(/couldn't check/i);
	});
});

describe("the page polls while a STACK answer is being checked", () => {
	/**
	 * Fake timers for the page's own timers only: promises and the
	 * setImmediate that flushPromises waits on stay real, so lazy components
	 * and replies still arrive.
	 */
	function fakeClock() {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
	}

	/** Lets replies and renders through, then moves the clock on. */
	async function wait(milliseconds: number) {
		await vi.advanceTimersByTimeAsync(milliseconds);
		for (let round = 0; round < 5; round++) {
			await flushPromises();
		}
	}

	test("shows \"Checking your answer\", asks again every 2 seconds, and stops once a verdict lands with the teacher answer", async () => {
		fakeClock();
		mockedAxios.get.mockResolvedValue(revealed("1+2x", "checking"));
		wrapper = mount(StudentQuestion, {
			props: { openQuestionId: question.id, phase: "closed", answerRevealed: true, title: "Week 3 quiz", name: "Sam" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
		await wait(0);
		await vi.waitFor(() => expect(mathFields()).toHaveLength(1), { timeout: 5000, interval: 20 });
		expect(pageText()).toContain("Checking your answer");
		expect(questionGets()).toBe(1);

		await wait(POLL_MS);
		expect(questionGets()).toBe(2);

		mockedAxios.get.mockResolvedValue(revealed("1+2x", "correct"));
		await wait(POLL_MS);
		expect(questionGets()).toBe(3);
		expect(pageText()).toContain("Correct");
		expect(pageText()).not.toContain("Checking your answer");
		await vi.waitFor(() => expect(renderedMaths()).toEqual(expect.arrayContaining(mathsOf(TEACHER_ANSWER))), { timeout: 5000, interval: 20 });

		await wait(POLL_MS * 10);
		expect(questionGets()).toBe(3);
	});
});
