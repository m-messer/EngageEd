import { currentQuestionResponseSchema, type CurrentQuestionResponse, studentQuestionEnvelopeSchema } from "@engageed/shared";
import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import StudentQuestion from "../../../src/components/StudentQuestion.vue";
import { mathFields, typeMaths } from "../../fakeMathLive";
import { type MockedAxios, settle, uuid, vuetify } from "../../questions";
import { httpError } from "../../utils";

// ADR-014, the shell's side: Send answer waits while the maths answer's
// preview is pending or says the answer is unreadable, ties the reason to the
// button, and lets the student send when the preview could not be made. The
// real clock is used, as the maths acceptance specs do, so each wait for the
// 600 ms debounce is real. MathLive and the speech engine are stand-ins; axios
// is the global mock.

vi.mock("mathlive", async () => (await import("../../fakeMathLive")).fakeMathLiveModule());
vi.mock("@/content/speech", () => ({ speakMathml: vi.fn(async () => null) }));

global.ResizeObserver = require("resize-observer-polyfill");

const mockedAxios = axios as unknown as MockedAxios;

const PREVIEW_URL = "/api/participants/me/preview";
const UNREADABLE = "We can't read this as maths yet. Check for a missing number, bracket or symbol.";
const WAIT = { timeout: 5000, interval: 20 };

const question = studentQuestionEnvelopeSchema.parse({ id: uuid(1), type: "io.github.m-messer.engageed.maths-expression", prompt: "Simplify x plus x.", content: {} });
const stackQuestion = studentQuestionEnvelopeSchema.parse({ id: uuid(2), type: "io.github.m-messer.engageed.stack", prompt: "Write two x plus one.", content: {} });
const choice = studentQuestionEnvelopeSchema.parse({
	id: uuid(3),
	type: "io.github.m-messer.engageed.mcq",
	prompt: "Pick one.",
	content: { allowMultiple: false, options: [{ id: uuid(11), text: "Red" }, { id: uuid(12), text: "Blue" }] },
});

function open(shown: typeof question | typeof stackQuestion | typeof choice, latex: string | null = null): { status: number, data: CurrentQuestionResponse } {
	const answer = latex === null ? null : { type: shown.type as "io.github.m-messer.engageed.maths-expression" | "io.github.m-messer.engageed.stack", latex };
	return { status: 200, data: currentQuestionResponseSchema.parse({ question: shown, phase: "open", answer, feedback: null }) };
}

let wrapper: VueWrapper | undefined;

async function mountQuestion(latex: string | null = null) {
	mockedAxios.get.mockResolvedValue(open(question, latex));
	wrapper = mount(StudentQuestion, {
		props: { openQuestionId: question.id, phase: "open", answerRevealed: false, title: "Week 3 quiz", name: "Sam" },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	await settle();
	return wrapper;
}

const sendButton = () => [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Send answer") as HTMLButtonElement;
const previews = () => mockedAxios.post.mock.calls.filter(([url]) => url === PREVIEW_URL);

/** Waits for MathLive to load and types into the answer's maths field. */
async function typeAnswer(latex: string) {
	await vi.waitFor(() => expect(mathFields()).toHaveLength(1), WAIT);
	typeMaths(mathFields()[0], latex);
	await settle();
}

/** The text of the element the Send button's aria-describedby names. */
function describedBy(): string {
	const ids = sendButton().getAttribute("aria-describedby")?.split(/\s+/).filter(Boolean) ?? [];
	return ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" ").replace(/\s+/g, " ").trim();
}

beforeEach(() => {
	document.body.innerHTML = "";
	mockedAxios.get.mockReset();
	mockedAxios.post.mockReset();
	mockedAxios.put.mockReset();
	mockedAxios.put.mockImplementation(async (_url: string, body: { answer: unknown }) => ({
		status: 200,
		data: { answer: body.answer, updatedAt: "2026-12-10T10:00:01.000Z" },
	}));
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("StudentQuestion with a maths answer: the preview and Send answer", () => {
	test("Send answer is disabled as soon as an answer is typed, before the preview has been asked for", async () => {
		mockedAxios.post.mockResolvedValue({ status: 200, data: { status: "read", latex: "x+x" } });
		await mountQuestion();
		await typeAnswer("x+x");

		expect(previews()).toHaveLength(0);
		expect(sendButton().disabled).toBe(true);
	});

	test("Send answer is enabled once the preview reads the answer, and sends it", async () => {
		mockedAxios.post.mockResolvedValue({ status: 200, data: { status: "read", latex: "x+x" } });
		await mountQuestion();
		await typeAnswer("x+x");

		await vi.waitFor(() => expect(sendButton().disabled).toBe(false), WAIT);
		sendButton().click();
		await settle();

		expect(previews()[0][1]).toStrictEqual({ questionId: question.id, latex: "x+x" });
		expect(mockedAxios.put).toHaveBeenCalledTimes(1);
		expect(mockedAxios.put.mock.calls[0][1]).toStrictEqual({ questionId: question.id, answer: { type: "io.github.m-messer.engageed.maths-expression", latex: "x+x" } });
	});

	test("Send answer stays disabled while the preview says unreadable, and names the reason as its description", async () => {
		mockedAxios.post.mockResolvedValue({ status: 200, data: { status: "unreadable", reason: UNREADABLE } });
		await mountQuestion();
		await typeAnswer("x^");

		await vi.waitFor(() => expect(document.body.textContent).toContain(UNREADABLE), WAIT);

		expect(sendButton().disabled).toBe(true);
		expect(describedBy()).toContain(UNREADABLE);
		sendButton().click();
		await settle();
		expect(mockedAxios.put).not.toHaveBeenCalled();
	});

	test("correcting an unreadable answer releases Send answer and drops the description", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { status: "unreadable", reason: UNREADABLE } });
		mockedAxios.post.mockResolvedValue({ status: 200, data: { status: "read", latex: "x^2" } });
		await mountQuestion();
		await typeAnswer("x^");
		await vi.waitFor(() => expect(describedBy()).toContain(UNREADABLE), WAIT);

		await typeAnswer("x^2");

		await vi.waitFor(() => expect(sendButton().disabled).toBe(false), WAIT);
		expect(describedBy()).not.toContain(UNREADABLE);
	});

	test("an unchecked preview lets the student send", async () => {
		mockedAxios.post.mockResolvedValue({ status: 200, data: { status: "unchecked" } });
		await mountQuestion();
		await typeAnswer("x+x");

		await vi.waitFor(() => expect(previews()).toHaveLength(1), WAIT);
		await vi.waitFor(() => expect(sendButton().disabled).toBe(false), WAIT);
		sendButton().click();
		await settle();

		expect(mockedAxios.put).toHaveBeenCalledTimes(1);
	});

	test("a 503 from the preview lets the student send", async () => {
		mockedAxios.post.mockRejectedValue(httpError(503, { error: "Unavailable." }, PREVIEW_URL));
		await mountQuestion();
		await typeAnswer("x+x");

		await vi.waitFor(() => expect(previews()).toHaveLength(1), WAIT);
		await vi.waitFor(() => expect(sendButton().disabled).toBe(false), WAIT);
		sendButton().click();
		await settle();

		expect(mockedAxios.put).toHaveBeenCalledTimes(1);
	});

	test("an answer restored from the server is previewed once, and Send answer waits for it", async () => {
		mockedAxios.post.mockResolvedValue({ status: 200, data: { status: "unreadable", reason: UNREADABLE } });
		await mountQuestion("x^");

		expect(sendButton().disabled).toBe(true);
		await vi.waitFor(() => expect(previews()).toHaveLength(1), WAIT);
		expect(previews()[0][1]).toStrictEqual({ questionId: question.id, latex: "x^" });
		await vi.waitFor(() => expect(document.body.textContent).toContain(UNREADABLE), WAIT);
		expect(sendButton().disabled).toBe(true);
	});

	test("the blocked state does not follow the student to the next question", async () => {
		mockedAxios.post.mockResolvedValue({ status: 200, data: { status: "unreadable", reason: UNREADABLE } });
		const mounted = await mountQuestion();
		await typeAnswer("x^");
		await vi.waitFor(() => expect(describedBy()).toContain(UNREADABLE), WAIT);

		mockedAxios.get.mockResolvedValue(open(choice));
		await mounted.setProps({ openQuestionId: choice.id });
		await settle();

		expect(sendButton().disabled).toBe(false);
		expect(sendButton().getAttribute("aria-describedby") ?? "").not.toContain("-preview");
		expect(describedBy()).not.toContain(UNREADABLE);
	});

	test("nor to another maths question, whose empty answer is not blocked", async () => {
		mockedAxios.post.mockResolvedValue({ status: 200, data: { status: "unreadable", reason: UNREADABLE } });
		const mounted = await mountQuestion();
		await typeAnswer("x^");
		await vi.waitFor(() => expect(describedBy()).toContain(UNREADABLE), WAIT);

		mockedAxios.get.mockResolvedValue(open(stackQuestion));
		await mounted.setProps({ openQuestionId: stackQuestion.id });
		await settle();

		expect(sendButton().disabled).toBe(false);
		expect(describedBy()).not.toContain(UNREADABLE);
	});

	test("a multiple-choice question is never blocked and asks for no preview", async () => {
		await mountQuestion();
		mockedAxios.get.mockResolvedValue(open(choice));
		await wrapper!.setProps({ openQuestionId: choice.id });
		await settle();

		document.querySelectorAll<HTMLInputElement>("input[type=radio]")[0].click();
		await settle();

		expect(sendButton().disabled).toBe(false);
		expect(previews()).toHaveLength(0);
	});
});
