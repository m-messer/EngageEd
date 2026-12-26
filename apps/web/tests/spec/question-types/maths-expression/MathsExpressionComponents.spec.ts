import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import { mathsExpressionWebPlugin } from "@engageed/plugin-maths-expression/web";
import { mathsExpressionQuestion, uuid } from "../../../questionFixtures";
import { mathsOf, renderedMaths } from "../../../renderedMaths";
import { type MathsExpressionFeedback as Feedback, type MathsExpressionStudentQuestion } from "@engageed/plugin-maths-expression";

vi.mock("@/content/speech", () => ({ speakMathml: vi.fn(async () => null) }));

const { feedback: MathsExpressionFeedback } = await mathsExpressionWebPlugin.web.loadStudentComponents();
const { summary: MathsExpressionSummary } = await mathsExpressionWebPlugin.web.loadInstructorComponents();

const vuetify = createVuetify({ components, directives });

const question: MathsExpressionStudentQuestion = { id: uuid(1), type: "io.github.m-messer.engageed.maths-expression", prompt: "Simplify x plus x.", content: {} };

function feedback(acceptedAnswers: string[], checkFailed = false): Feedback {
	return { type: "io.github.m-messer.engageed.maths-expression", verdict: checkFailed ? "ungraded" : "correct", explanation: "", acceptedAnswers, checkFailed };
}

let wrapper: { unmount(): void } | undefined;

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	document.body.innerHTML = "";
});

const text = () => document.body.textContent?.replace(/\s+/g, " ") ?? "";

/** The accessible name a list gets from the element it is labelled by. */
function listName(): string {
	const id = document.querySelector("ul")?.getAttribute("aria-labelledby") ?? "";
	return document.getElementById(id)?.textContent?.trim() ?? "";
}

describe("MathsExpressionFeedback", () => {
	function mountFeedback(value: Feedback) {
		wrapper = mount(MathsExpressionFeedback, {
			props: { question, answer: { type: "io.github.m-messer.engageed.maths-expression", latex: "x+x" }, feedback: value, idPrefix: "f" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
	}

	test("one accepted answer is headed in the singular, and names the list it heads", async () => {
		mountFeedback(feedback(["2x"]));

		expect(listName()).toBe("Accepted answer");
		await vi.waitFor(() => expect(renderedMaths()).toEqual(mathsOf("2x")), { timeout: 5000, interval: 20 });
	});

	test("several are headed in the plural, in order", async () => {
		mountFeedback(feedback(["2x", "x+x"]));

		expect(listName()).toBe("Accepted answers");
		await vi.waitFor(() => expect(renderedMaths()).toEqual(mathsOf("2x", "x+x")), { timeout: 5000, interval: 20 });
	});

	test("a failed check says so in words, beside an icon hidden from screen readers", () => {
		mountFeedback(feedback(["2x"], true));

		const note = [...document.querySelectorAll("p")].find((paragraph) => /couldn't check your answer/i.test(paragraph.textContent ?? ""));
		expect(note).toBeDefined();
		expect(note!.querySelector(".v-icon")?.getAttribute("aria-hidden")).toBe("true");
	});

	test("a failed check asks the student to check their answer themselves against the accepted answers", () => {
		mountFeedback(feedback(["2x", "x+x"], true));

		const note = [...document.querySelectorAll("p")].find((paragraph) => /couldn't check your answer/i.test(paragraph.textContent ?? ""));
		expect(note?.textContent?.trim()).toBe("We couldn't check your answer this time. Use the accepted answers below to check it yourself.");
	});
});

describe("MathsExpressionSummary", () => {
	function mountSummary(acceptedAnswers: string[], maxGroups: number) {
		wrapper = mount(MathsExpressionSummary, {
			props: { question: mathsExpressionQuestion(1, { content: { acceptedAnswers, maxGroups } }), idPrefix: "s" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
	}

	test("names its list of accepted answers and says how many groups the results show at first", () => {
		mountSummary(["2x", "x+x"], 7);

		expect(listName()).toBe("Accepted answers");
		expect(text()).toContain("Results show 7 answer groups at first.");
	});

	test("in the singular for one answer and one group", () => {
		mountSummary(["2x"], 1);

		expect(listName()).toBe("Accepted answer");
		expect(text()).toContain("Results show 1 answer group at first.");
	});
});
