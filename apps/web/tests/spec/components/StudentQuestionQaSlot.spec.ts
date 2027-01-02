import { type StudentQuestionEnvelope as Question } from "@engageed/shared";
import { mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import StudentQuestion from "../../../src/components/StudentQuestion.vue";
import { type MockedAxios, settle, uuid, vuetify } from "../../questions";

// Component tests for a Q&A slot on screen (F18): the session's state says
// the question is a slot, so the student sees its prompt and no answer to
// send, whatever its type, and the join page puts the Q&A panel after it.

global.ResizeObserver = require("resize-observer-polyfill");

const mockedAxios = axios as unknown as MockedAxios;

const slotOfUnknownType: Question = {
	id: uuid(1),
	type: "org.example.discussion",
	prompt: "Anything unclear?",
	content: {},
};

const slotOfKnownType: Question = {
	id: uuid(2),
	type: "io.github.m-messer.engageed.mcq",
	prompt: "Favourite colour?",
	content: { allowMultiple: false, options: [{ id: uuid(11), text: "Red" }, { id: uuid(12), text: "Blue" }] },
};

let wrapper: VueWrapper | undefined;

async function mountSlot(question: Question, phase: "open" | "closed" = "open") {
	mockedAxios.get.mockResolvedValue({ status: 200, data: { question, phase, answer: null, feedback: null } });
	wrapper = mount(StudentQuestion, {
		props: { openQuestionId: question.id, phase, title: "Week 3 quiz", name: "Sam", qaSlot: true },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	await settle();
	return wrapper;
}

const prompt = () => document.querySelector<HTMLElement>("[id^='student-question-'][id$='-prompt']");
const status = () => document.querySelector("[role=status]")?.textContent?.trim() ?? "";
const buttons = () => [...document.querySelectorAll("button")].map((button) => button.textContent?.trim());

beforeEach(() => {
	document.body.innerHTML = "";
	mockedAxios.get.mockReset();
	mockedAxios.put.mockReset();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("StudentQuestion for a Q&A slot", () => {
	test("shows the prompt of a slot whose type this app does not have, and never says it cannot be shown", async () => {
		await mountSlot(slotOfUnknownType);

		expect(prompt()?.textContent?.trim()).toBe("Anything unclear?");
		expect(status()).not.toContain("can’t be shown");
		expect(buttons()).not.toContain("Send answer");
	});

	test("shows no answer component and no Send answer, whatever the slot's type", async () => {
		await mountSlot(slotOfKnownType);

		expect(prompt()?.textContent?.trim()).toBe("Favourite colour?");
		expect(document.querySelectorAll("input[type=radio]")).toHaveLength(0);
		expect(buttons()).not.toContain("Send answer");
	});

	test("focuses the slot's prompt once it loads when focus has nowhere to be", async () => {
		await mountSlot(slotOfUnknownType);

		expect(document.activeElement).toBe(prompt());
	});
});
