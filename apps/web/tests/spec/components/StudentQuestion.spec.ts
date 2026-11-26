import { QUESTION_CLOSED, type StudentQuestion as Question } from "@engageed/shared";
import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import StudentQuestion from "../../../src/components/StudentQuestion.vue";
import { type MockedAxios, settle, uuid, vuetify } from "../../questions";
import { deferred, httpError, networkError } from "../../utils";

// Component tests for the student's open question beyond the acceptance
// spec: loading and failure states, and how messages are cleared. axios is
// the global mock from vitest.setup.ts.

global.ResizeObserver = require("resize-observer-polyfill");

const mockedAxios = axios as unknown as MockedAxios;

const QUESTION_URL = "/api/participants/me/question";
const RESPONSE_URL = "/api/participants/me/response";
const SENT = "Answer sent. You can change it until the question closes.";
const NEW_QUESTION = "A new question is open.";

const red = uuid(11);
const question: Question = {
	id: uuid(1),
	type: "mcq",
	prompt: "Favourite colour?",
	content: { allowMultiple: false, options: [{ id: red, text: "Red" }, { id: uuid(12), text: "Blue" }] },
};

let wrapper: VueWrapper | undefined;

async function mountQuestion(openQuestionId: string | null = question.id, focusPrompt = false) {
	wrapper = mount(StudentQuestion, {
		props: { openQuestionId, title: "Week 3 quiz", name: "Sam", focusPrompt },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	await settle();
	return wrapper;
}

const status = () => document.querySelector("[role=status]")?.textContent?.trim() ?? "";
const alert = () => document.querySelector("[role=alert]")?.textContent?.trim() ?? "";
const sendButton = () => [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Send answer")!;
/** The prompt: the focusable element under the "Question" h1, which holds the rendered Markdown (ADR-005). */
const prompt = () => document.querySelector<HTMLElement>("[id^='student-question-'][id$='-prompt']");
/** The prompt's text, without the line break that ends a rendered paragraph. */
const promptText = () => prompt()?.textContent?.trim();
const radio = (index: number) => document.querySelectorAll<HTMLInputElement>("input[type=radio]")[index];

beforeEach(() => {
	document.body.innerHTML = "";
	mockedAxios.get.mockReset();
	mockedAxios.put.mockReset();
	mockedAxios.get.mockResolvedValue({ status: 200, data: { question, phase: "open", answer: null, feedback: null } });
	mockedAxios.put.mockImplementation(async (_url: string, body: { answer: unknown }) => ({
		status: 200,
		data: { answer: body.answer, updatedAt: "2026-11-19T10:00:01.000Z" },
	}));
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("StudentQuestion", () => {
	test("says who the student is in as, above the Question heading, the only h1", async () => {
		await mountQuestion();

		const identity = [...document.querySelectorAll("p")].find((p) => /You[’']re in as Sam/.test(p.textContent ?? ""));
		expect(identity).toBeDefined();
		expect(document.querySelectorAll("h1")).toHaveLength(1);
		expect(identity!.compareDocumentPosition(document.querySelector("h1")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	test("with focusPrompt, focuses the prompt once the question has loaded", async () => {
		await mountQuestion(question.id, true);

		expect(document.activeElement).toBe(prompt());
	});

	test("never takes focus from a control that is still on the page", async () => {
		const elsewhere = document.body.appendChild(document.createElement("button"));
		elsewhere.focus();
		await mountQuestion();

		expect(document.activeElement).toBe(elsewhere);

		const next: Question = { ...question, id: uuid(2), prompt: "Next?" };
		mockedAxios.get.mockResolvedValue({ status: 200, data: { question: next, phase: "open", answer: null, feedback: null } });
		await wrapper!.setProps({ openQuestionId: next.id });
		await settle();

		expect(promptText()).toBe("Next?");
		expect(document.activeElement).toBe(elsewhere);
	});

	test("with focus nowhere (on the body), focuses the prompt once the question has loaded", async () => {
		await mountQuestion();

		expect(document.activeElement).toBe(prompt());
	});

	test("focus on Send answer when the question closes and the next opens moves to the new prompt, which is announced", async () => {
		const w = await mountQuestion();
		sendButton().focus();
		await w.setProps({ openQuestionId: null });
		await settle();
		expect(document.activeElement, "the closed question's button keeps focus").toBe(sendButton());

		const next: Question = { ...question, id: uuid(2), prompt: "Next?" };
		mockedAxios.get.mockResolvedValue({ status: 200, data: { question: next, phase: "open", answer: null, feedback: null } });
		await w.setProps({ openQuestionId: next.id });
		await settle();

		expect(promptText()).toBe("Next?");
		expect(document.activeElement).toBe(prompt());
		expect(status()).toBe(NEW_QUESTION);
	});

	test("focus on an option when the question switches straight to the next moves to the new prompt", async () => {
		const w = await mountQuestion();
		radio(0).focus();
		const next: Question = { ...question, id: uuid(2), prompt: "Next?" };
		mockedAxios.get.mockResolvedValue({ status: 200, data: { question: next, phase: "open", answer: null, feedback: null } });
		await w.setProps({ openQuestionId: next.id });
		await settle();

		expect(document.activeElement).toBe(prompt());
		expect(status()).toBe(NEW_QUESTION);
	});

	test("announces that a question is open once it has loaded, until the student chooses", async () => {
		await mountQuestion();

		expect(status()).toBe(NEW_QUESTION);
		radio(0).click();
		await settle();
		expect(status()).toBe("");
	});

	test("says it is loading the question until it arrives", async () => {
		const pending = deferred<unknown>();
		mockedAxios.get.mockReturnValueOnce(pending.promise);
		await mountQuestion();

		expect(status()).toMatch(/loading/i);
		pending.resolve({ status: 200, data: { question, phase: "open", answer: null, feedback: null } });
		await settle();
		expect(promptText()).toBe(question.prompt);
		expect(prompt()?.id).toBe(`student-question-${question.id}-prompt`);
	});

	test("a question that failed to load says why and can be fetched again", async () => {
		mockedAxios.get.mockRejectedValueOnce(networkError(QUESTION_URL));
		await mountQuestion();

		expect(alert()).toMatch(/cannot connect/i);
		[...document.querySelectorAll("button")].find((b) => /try again/i.test(b.textContent ?? ""))!.click();
		await settle();
		expect(mockedAxios.get).toHaveBeenCalledTimes(2);
		expect(promptText()).toBe(question.prompt);
	});

	test("sends the chosen answer as JSON and says so politely", async () => {
		await mountQuestion();
		radio(0).click();
		await settle();
		sendButton().click();
		await settle();

		expect(mockedAxios.put).toHaveBeenCalledWith(
			RESPONSE_URL,
			{ questionId: question.id, answer: { type: "mcq", optionIds: [red] } },
			expect.objectContaining({ headers: expect.objectContaining({ "Content-Type": "application/json" }) }),
		);
		expect(status()).toBe(SENT);
		expect(document.querySelector("[role=status]")?.getAttribute("aria-live")).toBe("polite");
	});

	test("with nothing chosen, nothing is sent and the contract's message is shown", async () => {
		await mountQuestion();
		sendButton().click();
		await settle();

		expect(mockedAxios.put).not.toHaveBeenCalled();
		expect(alert()).toBe("You must choose an option.");
		expect(status(), "the new-question announcement no longer applies").toBe("");
		radio(1).click();
		await settle();
		expect(alert(), "choosing clears it").toBe("");
	});

	test("a refused answer shows the API's message; changing the choice clears an earlier confirmation", async () => {
		await mountQuestion();
		radio(0).click();
		await settle();
		sendButton().click();
		await settle();
		expect(status()).toBe(SENT);

		radio(1).click();
		await settle();
		expect(status()).toBe("");
		mockedAxios.put.mockRejectedValueOnce(httpError(429, { error: "You are sending answers too quickly." }, RESPONSE_URL));
		sendButton().click();
		await settle();
		expect(alert()).toBe("You are sending answers too quickly.");
		expect(radio(1).checked).toBe(true);
	});

	test("once closed it says so, disables the options and Send answer, and a new question starts afresh", async () => {
		const w = await mountQuestion();
		radio(0).click();
		await settle();
		await w.setProps({ openQuestionId: null });
		await settle();

		expect(status()).toContain(QUESTION_CLOSED);
		expect(sendButton().disabled).toBe(true);
		expect(radio(0).disabled && radio(1).disabled).toBe(true);
		expect(mockedAxios.get).toHaveBeenCalledTimes(1);

		const next: Question = { ...question, id: uuid(2), prompt: "Next?" };
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { question: next, phase: "open", answer: null, feedback: null } });
		await w.setProps({ openQuestionId: next.id });
		await settle();
		expect(promptText()).toBe("Next?");
		expect(status()).toBe(NEW_QUESTION);
		expect(radio(0).checked || radio(1).checked).toBe(false);
		expect(sendButton().disabled).toBe(false);
	});

	test("a question reopened after it closed is fetched again, so an edit made while closed shows", async () => {
		const w = await mountQuestion();
		await w.setProps({ openQuestionId: null });
		await settle();
		const edited: Question = { ...question, prompt: "Favourite colour, really?" };
		mockedAxios.get.mockResolvedValue({ status: 200, data: { question: edited, phase: "open", answer: null, feedback: null } });

		await w.setProps({ openQuestionId: question.id });
		await settle();

		expect(mockedAxios.get).toHaveBeenCalledTimes(2);
		expect(promptText()).toBe("Favourite colour, really?");
		expect(sendButton().disabled).toBe(false);
	});

	test("a question that closed before it could be fetched says it is closed, with nothing to send", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { question: null, phase: null, answer: null, feedback: null } });
		await mountQuestion();

		expect(status()).toContain(QUESTION_CLOSED);
		expect(sendButton()).toBeUndefined();
	});

	test("an earlier fetch that answers late does not replace a newer question", async () => {
		const slow = deferred<unknown>();
		mockedAxios.get.mockReturnValueOnce(slow.promise);
		const w = await mountQuestion();
		const next: Question = { ...question, id: uuid(2), prompt: "Next?" };
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { question: next, phase: "open", answer: null, feedback: null } });
		await w.setProps({ openQuestionId: next.id });
		await settle();
		slow.resolve({ status: 200, data: { question, phase: "open", answer: null, feedback: null } });
		await settle();

		expect(promptText()).toBe("Next?");
	});
});
