import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { createVuetify } from "vuetify";
import { plainText } from "../../support/accessibility.js";
import { answerOf, feedbackOf, HOSTILE_TEXTS, studentQuestion } from "../../support/fixtures.js";
import { withMarkedKit } from "../../support/hostKit.js";
import { keep, place, studentComponent } from "../../support/web.js";

/*
 * What a student sees once the answer is revealed (AC6), below the verdict
 * and above the explanation, which the shell shows for every type: their own
 * answer and the accepted answers, as plain text (AC7), with an icon beside
 * each heading that a screen reader skips, so nothing is told by colour
 * alone. A poll has no accepted answers to show.
 */

async function mountFeedback(answer: unknown, feedback: unknown, kit = false) {
	const component = await studentComponent("feedback");
	return keep(
		mount(component, {
			props: { question: studentQuestion(), answer, feedback, idPrefix: "short" } as Record<string, unknown>,
			global: { plugins: [createVuetify()], ...(kit ? withMarkedKit : {}) },
			attachTo: place(),
		}),
	);
}

const items = (wrapper: { findAll(selector: string): { text(): string }[] }) => wrapper.findAll("li").map((item) => plainText(item.text()));

describe("a short answer's feedback", () => {
	it("puts its headings at level two, directly under the shell's level-one question heading", async () => {
		const wrapper = await mountFeedback(answerOf("oxygen"), feedbackOf("incorrect", ["carbon dioxide"]));

		const headings = wrapper.findAll("h1, h2, h3, h4, h5, h6").map((heading) => [heading.element.tagName, plainText(heading.text())]);
		expect(headings).toEqual([
			["H2", "Your answer"],
			["H2", "Accepted answers"],
		]);
	});

	it("shows the student's own answer under \"Your answer\"", async () => {
		const wrapper = await mountFeedback(answerOf("oxygen"), feedbackOf("incorrect", ["carbon dioxide"]));

		const text = plainText(wrapper.text());
		expect(text).toContain("Your answer");
		expect(text.indexOf("oxygen")).toBeGreaterThan(text.indexOf("Your answer"));
	});

	it("lists the accepted answers under \"Accepted answers\", in the instructor's order", async () => {
		const wrapper = await mountFeedback(answerOf("oxygen"), feedbackOf("incorrect", ["carbon dioxide", "CO2", "co 2"]));

		expect(plainText(wrapper.text())).toContain("Accepted answers");
		expect(items(wrapper)).toEqual(["carbon dioxide", "CO2", "co 2"]);
	});

	it("shows the same for a correct answer", async () => {
		const wrapper = await mountFeedback(answerOf("co2"), feedbackOf("correct", ["CO2"]));

		expect(plainText(wrapper.text())).toContain("Your answer");
		expect(items(wrapper)).toEqual(["CO2"]);
	});

	it("shows no accepted answers for a poll, which has none to give", async () => {
		const wrapper = await mountFeedback(answerOf("tired"), feedbackOf("ungraded", []));

		const text = plainText(wrapper.text());
		expect(text).not.toContain("Accepted answer");
		expect(text).toContain("tired");
		expect(wrapper.findAll("li")).toHaveLength(0);
	});

	it("shows a student who did not answer the accepted answers and no answer of theirs", async () => {
		const wrapper = await mountFeedback(null, feedbackOf("unanswered", ["CO2"]));

		const text = plainText(wrapper.text());
		expect(items(wrapper)).toEqual(["CO2"]);
		expect(text).not.toContain("null");
		expect(text).not.toContain("undefined");
	});

	it("puts an icon beside each part, hidden from screen readers, so it is not told by colour alone", async () => {
		const wrapper = await mountFeedback(answerOf("oxygen"), feedbackOf("incorrect", ["CO2"]));

		const icons = wrapper.findAll(".v-icon");
		expect(icons.length).toBeGreaterThanOrEqual(1);
		expect(icons.every((icon) => icon.attributes("aria-hidden") === "true")).toBe(true);
	});

	it.each(HOSTILE_TEXTS)("shows %s, as the student's answer and as an accepted answer, literally", async (hostile) => {
		const wrapper = await mountFeedback(answerOf(hostile), feedbackOf("correct", [hostile]), true);

		expect(wrapper.text().split(hostile).length - 1).toBe(2);
		expect(wrapper.find("img").exists()).toBe(false);
		expect(wrapper.find("[data-kit]").exists()).toBe(false);
		expect(document.body.querySelector("img")).toBeNull();
	});
});
