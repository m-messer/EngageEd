import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import { mathsExpressionWebPlugin } from "@engageed/plugin-maths-expression/web";
import { uuid } from "../../../questionFixtures";
import { type MathsExpressionFeedback as Feedback, type MathsExpressionStudentQuestion } from "@engageed/plugin-maths-expression";

// When a student's answer to a maths expression question could not be
// checked, the note points to the accepted answers in the same number as
// their heading: singular for one, plural for several.

vi.mock("@/content/speech", () => ({ speakMathml: vi.fn(async () => null) }));

const { feedback: MathsExpressionFeedback } = await mathsExpressionWebPlugin.web.loadStudentComponents();

const vuetify = createVuetify({ components, directives });

const question: MathsExpressionStudentQuestion = { id: uuid(1), type: "io.github.m-messer.engageed.maths-expression", prompt: "Simplify x plus x.", content: {} };

function failedCheck(acceptedAnswers: string[]): Feedback {
	return { type: "io.github.m-messer.engageed.maths-expression", verdict: "ungraded", explanation: "", acceptedAnswers, checkFailed: true };
}

let wrapper: { unmount(): void } | undefined;

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	document.body.innerHTML = "";
});

function mountFeedback(feedback: Feedback): string {
	wrapper = mount(MathsExpressionFeedback, {
		props: { question, answer: { type: "io.github.m-messer.engageed.maths-expression", latex: "x+x" }, feedback, idPrefix: "f" },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	return document.body.textContent?.replace(/\s+/g, " ") ?? "";
}

describe("MathsExpressionFeedback when the check failed", () => {
	test("points to one accepted answer in the singular", () => {
		const text = mountFeedback(failedCheck(["2x"]));

		expect(text).toContain("Use the accepted answer below to check it yourself.");
		expect(text).not.toContain("accepted answers below");
	});

	test("points to several in the plural", () => {
		const text = mountFeedback(failedCheck(["2x", "x+x"]));

		expect(text).toContain("Use the accepted answers below to check it yourself.");
	});
});
