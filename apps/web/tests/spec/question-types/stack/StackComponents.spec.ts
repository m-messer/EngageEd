import { mount } from "@vue/test-utils";
import type { Component } from "vue";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import { questionType } from "../../../../src/question-types";
import { stackQuestion, type StackFixture, uuid } from "../../../questionFixtures";
import { mathsOf, renderedMaths } from "../../../renderedMaths";
import { type StackFeedback as Feedback, type StackStudentQuestion } from "@engageed/plugin-stack";

// The STACK type's summary and feedback components, taken from the web
// registry's plugin through its loaders (ADR-015) so these tests leave the type's file layout to the implementation
// (it may share components with the maths expression type).
//
// - Summary (the question list): the teacher answer as maths in a list or
//   block named "Teacher answer", the answer test by its editor label, and
//   how many answer groups the results show at first.
// - Feedback (a student, once revealed): the teacher answer as maths in a
//   list named "Accepted answer", as a maths expression question with one
//   accepted answer shows it, and a "couldn't check your answer" note in
//   words beside an icon hidden from screen readers when the check failed.

vi.mock("@/content/speech", () => ({ speakMathml: vi.fn(async () => null) }));

const vuetify = createVuetify({ components, directives });

const question: StackStudentQuestion = { id: uuid(1), type: "io.github.m-messer.engageed.stack", prompt: "Write two x plus one.", content: {} };

function feedback(checkFailed = false): Feedback {
	return { type: "io.github.m-messer.engageed.stack", verdict: checkFailed ? "ungraded" : "correct", explanation: "", acceptedAnswers: ["2x+1"], checkFailed };
}

/** The STACK type's component of this kind, from the registry's plugin as the loader of its role gives it. */
async function stackComponent(kind: "summary" | "feedback"): Promise<Component> {
	const plugin = questionType("io.github.m-messer.engageed.stack");
	expect(plugin, "the web registry has a \"stack\" type").toBeDefined();
	if (kind === "summary") {
		return (await plugin!.web.loadInstructorComponents()).summary;
	}
	return (await plugin!.web.loadStudentComponents()).feedback;
}

let wrapper: { unmount(): void } | undefined;

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	document.body.innerHTML = "";
});

const text = () => document.body.textContent?.replace(/\s+/g, " ") ?? "";

/** The names of the lists on the page, from the elements they are labelled by. */
function listNames(): string[] {
	return [...document.querySelectorAll("ul[aria-labelledby], ol[aria-labelledby]")]
		.map((list) => document.getElementById(list.getAttribute("aria-labelledby") ?? "")?.textContent?.trim() ?? "");
}

describe("STACK feedback", () => {
	async function mountFeedback(value: Feedback) {
		wrapper = mount(await stackComponent("feedback"), {
			props: { question, answer: { type: "io.github.m-messer.engageed.stack", latex: "1+2x" }, feedback: value, idPrefix: "f" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
	}

	test("shows the teacher answer as maths in a list named \"Accepted answer\"", async () => {
		await mountFeedback(feedback());

		expect(listNames()).toContain("Accepted answer");
		await vi.waitFor(() => expect(renderedMaths()).toEqual(mathsOf("2x+1")), { timeout: 5000, interval: 20 });
		expect(text()).not.toMatch(/couldn't check/i);
	});

	test("a failed check says so in words, beside an icon hidden from screen readers", async () => {
		await mountFeedback(feedback(true));

		const note = [...document.querySelectorAll("p")].find((paragraph) => /couldn't check your answer/i.test(paragraph.textContent ?? ""));
		expect(note).toBeDefined();
		// Any icon beside the words is decoration, hidden from screen readers.
		for (const icon of note!.querySelectorAll(".v-icon, svg")) {
			expect(icon.closest("[aria-hidden=true]"), "the icon is hidden from screen readers").not.toBeNull();
		}
	});
});

describe("STACK summary", () => {
	async function mountSummary(content: Partial<StackFixture["content"]>) {
		wrapper = mount(await stackComponent("summary"), {
			props: { question: stackQuestion(1, { content }), idPrefix: "s" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
	}

	test("shows the teacher answer as maths under \"Teacher answer\", the answer test by its label, and the groups shown at first", async () => {
		await mountSummary({ teacherAnswer: "x^2+2x+1", answerTest: "Expanded", maxGroups: 7 });

		expect(text()).toContain("Teacher answer");
		await vi.waitFor(() => expect(renderedMaths()).toEqual(mathsOf("x^2+2x+1")), { timeout: 5000, interval: 20 });
		expect(text()).toContain("Expanded");
		expect(text()).toContain("Results show 7 answer groups at first.");
	});

	test("in the singular for one group, with Equal up to order by its label rather than STACK's name", async () => {
		await mountSummary({ answerTest: "EqualComAss", maxGroups: 1 });

		expect(text()).toContain("Equal up to order");
		expect(text()).not.toContain("EqualComAss");
		expect(text()).toContain("Results show 1 answer group at first.");
	});
});
