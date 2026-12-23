import type { McqAnswer, McqFeedback as Feedback, McqStudentQuestion } from "../../../src/index.js";
import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, test } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import McqFeedback from "../../../src/components/McqFeedback.vue";
import { uuid } from "../../support/fixtures.js";

const vuetify = createVuetify({ components, directives });

const question: McqStudentQuestion = {
	id: uuid(1),
	type: "io.github.m-messer.engageed.mcq",
	prompt: "Which planet is largest?",
	content: {
		allowMultiple: false,
		options: [{ id: uuid(11), text: "Jupiter" }, { id: uuid(12), text: "Mars" }, { id: uuid(13), text: "Venus" }],
	},
};

function feedback(correctOptionIds: string[], verdict: Feedback["verdict"] = "incorrect"): Feedback {
	return { type: "io.github.m-messer.engageed.mcq", verdict, explanation: "", correctOptionIds };
}

const chose = (...optionIds: string[]): McqAnswer => ({ type: "io.github.m-messer.engageed.mcq", optionIds });

function mountFeedback(value: Feedback, answer: McqAnswer | null) {
	return mount(McqFeedback, {
		props: { question, answer, feedback: value, idPrefix: "f" },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
}

let wrapper: ReturnType<typeof mountFeedback> | undefined;

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

const rows = () => wrapper!.findAll("li").map((row) => row.text().replace(/\s+/g, " ").trim());

describe("McqFeedback", () => {
	test("a row per option in display order, marking the right one \"Correct answer\" and the student's \"Your choice\" in text", () => {
		wrapper = mountFeedback(feedback([uuid(11)]), chose(uuid(12)));

		expect(rows()).toEqual([
			expect.stringMatching(/^Jupiter\b.*Correct answer$/),
			expect.stringMatching(/^Mars\b.*Your choice$/),
			"Venus",
		]);
	});

	test("an option that is both right and chosen carries both marks", () => {
		wrapper = mountFeedback(feedback([uuid(11)], "correct"), chose(uuid(11)));

		expect(rows()[0]).toMatch(/Correct answer/);
		expect(rows()[0]).toMatch(/Your choice/);
	});

	test("with no answer and no right option (a poll nobody answered), no option is marked", () => {
		wrapper = mountFeedback(feedback([], "unanswered"), null);

		expect(rows()).toEqual(["Jupiter", "Mars", "Venus"]);
	});

	test("each mark has an icon beside its words, hidden from screen readers, so it is not told by colour alone", () => {
		wrapper = mountFeedback(feedback([uuid(11)]), chose(uuid(12)));

		const icons = wrapper.findAll("li .v-icon");
		expect(icons.length).toBeGreaterThanOrEqual(2);
		expect(icons.every((icon) => icon.attributes("aria-hidden") === "true")).toBe(true);
	});
});
