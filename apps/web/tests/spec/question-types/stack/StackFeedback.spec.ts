import { mount } from "@vue/test-utils";
import { afterEach, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import { stackWebPlugin } from "@engageed/plugin-stack/web";
import { uuid } from "../../../questionFixtures";
import { type StackFeedback as Feedback, type StackStudentQuestion } from "@engageed/plugin-stack";

// A STACK question has one teacher answer, so when a student's answer could
// not be checked the note points to it in the singular, as its heading does.

vi.mock("@/content/speech", () => ({ speakMathml: vi.fn(async () => null) }));

const { feedback: StackFeedback } = await stackWebPlugin.web.loadStudentComponents();

const vuetify = createVuetify({ components, directives });

const question: StackStudentQuestion = { id: uuid(1), type: "io.github.m-messer.engageed.stack", prompt: "Write two x plus one.", content: {} };
const feedback: Feedback = { type: "io.github.m-messer.engageed.stack", verdict: "ungraded", explanation: "", acceptedAnswers: ["2x+1"], checkFailed: true };

let wrapper: { unmount(): void } | undefined;

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	document.body.innerHTML = "";
});

test("a failed check points to the teacher answer in the singular", () => {
	wrapper = mount(StackFeedback, {
		props: { question, answer: { type: "io.github.m-messer.engageed.stack", latex: "1+2x" }, feedback, idPrefix: "f" },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});

	const text = document.body.textContent?.replace(/\s+/g, " ") ?? "";
	expect(text).toContain("Use the accepted answer below to check it yourself.");
	expect(text).not.toContain("accepted answers below");
});
