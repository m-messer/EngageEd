import { QUESTION_CLOSED, QUESTION_TYPE_UNAVAILABLE, type QuestionPhase, type StudentQuestionEnvelope as Question } from "@engageed/shared";
import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import StudentQuestion from "../../../src/components/StudentQuestion.vue";
import { registerQuestionType } from "../../../src/question-types";
import { fakeWebPlugin } from "../../fakePlugins";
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
	type: "io.github.m-messer.engageed.mcq",
	prompt: "Favourite colour?",
	content: { allowMultiple: false, options: [{ id: red, text: "Red" }, { id: uuid(12), text: "Blue" }] },
};

let wrapper: VueWrapper | undefined;

async function mountQuestion(openQuestionId: string | null = question.id, focusPrompt = false, phase: QuestionPhase | null = openQuestionId ? "open" : null, answerRevealed = false) {
	wrapper = mount(StudentQuestion, {
		props: { openQuestionId, phase, answerRevealed, title: "Week 3 quiz", name: "Sam", focusPrompt },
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
			{ questionId: question.id, answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [red] } },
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

describe("StudentQuestion, a closed question that stays on screen (ADR-011)", () => {
	const blue = uuid(12);
	const closedBody = (feedback: unknown = null, answer: unknown = { type: "io.github.m-messer.engageed.mcq", optionIds: [blue] }) => ({
		status: 200,
		data: { question, phase: "closed", answer, feedback },
	});
	const revealed = (verdict: string, explanation = "") => ({ type: "io.github.m-messer.engageed.mcq", verdict, explanation, correctOptionIds: [red] });
	const text = () => document.body.textContent?.replace(/\s+/g, " ") ?? "";
	const headingTexts = () => [...document.querySelectorAll("h1, h2, h3")].map((el) => el.textContent?.trim());

	test("closing refetches and keeps the same prompt element, shows the sent answer read-only and removes Send answer", async () => {
		const w = await mountQuestion();
		const shownPrompt = prompt();
		radio(0).click();
		await settle();
		mockedAxios.get.mockResolvedValue(closedBody());

		await w.setProps({ phase: "closed" });
		await settle();

		expect(mockedAxios.get).toHaveBeenCalledTimes(2);
		expect(prompt(), "the question is not replaced while it refetches").toBe(shownPrompt);
		expect(radio(1).checked, "the answer the API holds, not the unsent choice").toBe(true);
		expect(radio(0).checked).toBe(false);
		expect(radio(0).disabled && radio(1).disabled).toBe(true);
		expect(sendButton()).toBeUndefined();
		expect(status()).toContain(QUESTION_CLOSED);
	});

	test("Send answer goes the moment session:state says closed, before the refetch answers", async () => {
		const w = await mountQuestion();
		const pending = deferred<unknown>();
		mockedAxios.get.mockReturnValueOnce(pending.promise);

		await w.setProps({ phase: "closed" });
		await settle();

		expect(sendButton()).toBeUndefined();
		expect(radio(0).disabled).toBe(true);
		expect(status()).toContain(QUESTION_CLOSED);
		pending.resolve(closedBody());
		await settle();
	});

	test("focus on Send answer when the question closes moves to the prompt", async () => {
		const w = await mountQuestion();
		sendButton().focus();
		mockedAxios.get.mockResolvedValue(closedBody());

		await w.setProps({ phase: "closed" });
		await settle();

		expect(document.activeElement).toBe(prompt());
	});

	test("revealed: the verdict in words beside an icon, the type's feedback, the explanation under its heading, and the status says so", async () => {
		mockedAxios.get.mockResolvedValue(closedBody(revealed("incorrect", "Red is **warm**.")));
		await mountQuestion(question.id, false, "closed", true);

		const verdict = [...document.querySelectorAll("span, p")].find((el) => el.textContent?.trim() === "Incorrect");
		expect(verdict).toBeDefined();
		expect(verdict!.parentElement!.querySelector(".v-icon")).not.toBeNull();
		expect(text()).toContain("Correct answer");
		expect(text()).toContain("Your choice");
		expect(headingTexts()).toContain("Explanation");
		await vi.waitFor(() => expect([...document.querySelectorAll("strong")].map((el) => el.textContent)).toContain("warm"), { timeout: 5000 });
		expect(status()).toContain(QUESTION_CLOSED);
		expect(status()).toMatch(/revealed/i);
	});

	test.each([
		["correct", "Correct"],
		["partlyCorrect", "Partly correct"],
		["incorrect", "Incorrect"],
		["unanswered", "You didn’t answer"],
	])("the %s verdict reads \"%s\"", async (verdict, words) => {
		mockedAxios.get.mockResolvedValue(closedBody(revealed(verdict)));
		await mountQuestion(question.id, false, "closed", true);

		expect([...document.querySelectorAll("span")].some((el) => el.textContent?.trim() === words)).toBe(true);
	});

	test("ungraded: no verdict words, and no Explanation heading when there is none", async () => {
		mockedAxios.get.mockResolvedValue(closedBody(revealed("ungraded")));
		await mountQuestion(question.id, false, "closed", true);

		expect(text()).toContain("Your choice");
		expect(text()).not.toMatch(/Incorrect|Partly correct|You didn’t answer/);
		expect(headingTexts()).not.toContain("Explanation");
	});

	test("hiding takes the feedback away at once, and refetches", async () => {
		mockedAxios.get.mockResolvedValue(closedBody(revealed("incorrect", "Because.")));
		const w = await mountQuestion(question.id, false, "closed", true);
		const pending = deferred<unknown>();
		mockedAxios.get.mockReturnValueOnce(pending.promise);

		await w.setProps({ answerRevealed: false });
		await settle();

		expect(mockedAxios.get).toHaveBeenCalledTimes(2);
		expect(text()).not.toContain("Correct answer");
		expect(headingTexts()).not.toContain("Explanation");
		pending.resolve(closedBody());
		await settle();
		expect(status()).toContain(QUESTION_CLOSED);
	});

	test("feedback from an earlier reveal never shows again: cleared, reopened and closed revealed with the refetch failing", async () => {
		mockedAxios.get.mockResolvedValue(closedBody(revealed("incorrect", "The old explanation.")));
		const w = await mountQuestion(question.id, false, "closed", true);
		expect(text()).toContain("Correct answer");

		await w.setProps({ openQuestionId: null, phase: null, answerRevealed: false });
		await settle();
		const reopened = deferred<unknown>();
		mockedAxios.get.mockReturnValueOnce(reopened.promise);
		await w.setProps({ openQuestionId: question.id, phase: "open", answerRevealed: false });
		await settle();
		mockedAxios.get.mockRejectedValueOnce(networkError());
		await w.setProps({ phase: "closed", answerRevealed: true });
		await settle();

		expect(text(), "no feedback the student was not sent for this reveal").not.toContain("Correct answer");
		expect(headingTexts()).not.toContain("Explanation");
		expect(text()).not.toContain("The old explanation.");
		reopened.resolve({ status: 200, data: { question, phase: "open", answer: null, feedback: null } });
		await settle();
		expect(text()).not.toContain("Correct answer");
	});

	test("a reveal shows the feedback the refetch brings, not the one held from before", async () => {
		mockedAxios.get.mockResolvedValue(closedBody(revealed("incorrect", "The old explanation.")));
		const w = await mountQuestion(question.id, false, "closed", true);
		await w.setProps({ answerRevealed: false });
		await settle();
		const refetch = deferred<unknown>();
		mockedAxios.get.mockReturnValueOnce(refetch.promise);

		await w.setProps({ answerRevealed: true });
		await settle();
		expect(text(), "nothing while the reveal's refetch is in flight").not.toContain("The old explanation.");

		refetch.resolve(closedBody(revealed("correct", "The new explanation.")));
		await settle();
		expect(headingTexts()).toContain("Explanation");
		await vi.waitFor(() => expect(text()).toContain("The new explanation."), { timeout: 5000 });
	});

	test("reopening the same question refetches and makes it answerable again", async () => {
		mockedAxios.get.mockResolvedValue(closedBody());
		const w = await mountQuestion(question.id, false, "closed");
		mockedAxios.get.mockResolvedValue({ status: 200, data: { question, phase: "open", answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [blue] }, feedback: null } });

		await w.setProps({ phase: "open" });
		await settle();

		expect(mockedAxios.get).toHaveBeenCalledTimes(2);
		expect(radio(1).checked).toBe(true);
		expect(radio(0).disabled).toBe(false);
		expect(sendButton().disabled).toBe(false);
	});
});

describe("StudentQuestion, a question of a type this app does not have (B4, ADR-015)", () => {
	const CANNOT_SHOW = /This question can[’']t be shown here\./;
	const hologram = { id: uuid(9), type: "org.example.hologram", prompt: "Look at the hologram.", content: { beams: 3 } };

	const text = () => document.body.textContent?.replace(/\s+/g, " ") ?? "";

	/** The polite live regions holding the sentence that the question cannot be shown. */
	const cannotShowRegions = () => [...document.querySelectorAll("[aria-live=polite]")].filter((region) => CANNOT_SHOW.test(region.textContent ?? ""));

	test("says it can't be shown here, as text in a polite live region, with nothing to send and no error", async () => {
		mockedAxios.get.mockResolvedValue({ status: 200, data: { question: hologram, phase: "open", answer: null, feedback: null } });

		await mountQuestion(hologram.id);

		expect(cannotShowRegions()).toHaveLength(1);
		expect(sendButton()).toBeUndefined();
		expect(alert()).toBe("");
	});

	test("says the same once it is closed and its answer revealed", async () => {
		const feedback = { type: "org.example.hologram", verdict: "correct", explanation: "", beams: 3 };
		mockedAxios.get.mockResolvedValue({ status: 200, data: { question: hologram, phase: "closed", answer: { type: "org.example.hologram", beams: 2 }, feedback } });

		await mountQuestion(hologram.id, false, "closed", true);

		expect(cannotShowRegions()).toHaveLength(1);
		expect(text()).not.toMatch(/\bCorrect\b/);
		expect(alert()).toBe("");
	});

	test("a 409 from the API, whose plugin is not installed either, shows the API's sentence", async () => {
		mockedAxios.get.mockRejectedValue(httpError(409, { error: QUESTION_TYPE_UNAVAILABLE }, QUESTION_URL));

		await mountQuestion(hologram.id);

		expect(alert()).toContain(QUESTION_TYPE_UNAVAILABLE);
		expect(sendButton()).toBeUndefined();
	});
});

describe("StudentQuestion, a question whose type's components fail to load (F7)", () => {
	const BROKEN_TYPE = "org.example.broken-student";
	const broken = { id: uuid(10), type: BROKEN_TYPE, prompt: "Answer the broken question.", content: {} };
	let unregister: (() => void) | undefined;

	afterEach(() => {
		unregister?.();
		unregister = undefined;
	});

	test("says it could not be shown in an alert, so a screen reader announces it", async () => {
		unregister = registerQuestionType(fakeWebPlugin(BROKEN_TYPE, {
			loadStudentComponents: async () => {
				throw new Error("Failed to fetch dynamically imported module");
			},
		}, "Broken"));
		mockedAxios.get.mockResolvedValue({ status: 200, data: { question: broken, phase: "open", answer: null, feedback: null } });

		await mountQuestion(broken.id);

		const alerts = [...document.querySelectorAll("[role=alert]")].map((element) => element.textContent?.trim());
		expect(alerts).toContain("This question could not be shown. Reload the page to try again.");
	});
});
