import type { McqResults as Results } from "../../../src/index.js";
import { mount } from "@vue/test-utils";
import { describe, expect, test } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import McqResults from "../../../src/components/McqResults.vue";
import { mcqQuestion, uuid } from "../../support/fixtures.js";

const vuetify = createVuetify({ components, directives });

const question = mcqQuestion(1, {
	content: {
		options: [
			{ id: uuid(11), text: "Jupiter", correct: true },
			{ id: uuid(12), text: "Mars", correct: false },
			{ id: uuid(13), text: "Venus", correct: false },
		],
	},
});

function results(counts: number[], responseCount: number, optionIds = question.content.options.map((o) => o.id)): Results {
	return {
		sessionId: uuid(900),
		questionId: question.id,
		version: 1,
		responseCount,
		type: "io.github.m-messer.engageed.mcq",
		options: optionIds.map((optionId, i) => ({ optionId, count: counts[i] })),
	};
}

function mountResults(value: Results) {
	return mount(McqResults, {
		props: { question, results: value, idPrefix: "r" },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
}

const rows = (wrapper: ReturnType<typeof mountResults>) => wrapper.findAll("li");
const textOf = (el: { text: () => string }) => el.text().replace(/\s+/g, " ");

describe("McqResults", () => {
	test("a row per option in display order, each with its count and whole-number percentage of the responses as text", () => {
		const wrapper = mountResults(results([2, 1, 0], 3));

		expect(rows(wrapper).map(textOf)).toEqual([
			expect.stringMatching(/^Jupiter.*\b2\b.*\b67%/),
			expect.stringMatching(/^Mars.*\b1\b.*\b33%/),
			expect.stringMatching(/^Venus.*\b0\b.*\b0%/),
		]);
		wrapper.unmount();
	});

	test("each row has one progress bar, labelled by its option, whose value is the percentage shown", () => {
		const wrapper = mountResults(results([2, 1, 0], 3));

		const bars = rows(wrapper).map((row) => row.findAll("[role=progressbar]"));
		expect(bars.map((b) => b.length)).toEqual([1, 1, 1]);
		expect(bars.map(([bar]) => [bar.attributes("aria-valuenow"), bar.attributes("aria-valuemax")])).toEqual([["67", "100"], ["33", "100"], ["0", "100"]]);
		const [label] = (bars[0][0].attributes("aria-labelledby") ?? "").split(/\s+/);
		expect(document.getElementById(label)?.textContent?.trim()).toBe("Jupiter");
		wrapper.unmount();
	});

	test("each bar is also named by its count, so an option that is only maths still gives the bar words", () => {
		const wrapper = mountResults(results([2, 1, 0], 3));

		const [bar] = rows(wrapper)[0].findAll("[role=progressbar]");
		const labels = (bar.attributes("aria-labelledby") ?? "").split(/\s+/).map((id) => document.getElementById(id)?.textContent?.trim());
		expect(labels).toEqual(["Jupiter", ", 2 (67%)"]);
		wrapper.unmount();
	});

	test("correct options say Correct beside an icon; the others never say Correct", () => {
		const wrapper = mountResults(results([1, 0, 0], 1));
		const [jupiter, mars] = rows(wrapper);

		expect(jupiter.text()).toMatch(/\bCorrect\b/);
		expect(jupiter.find(".v-icon").exists()).toBe(true);
		expect(mars.text()).not.toMatch(/\bCorrect\b/);
		wrapper.unmount();
	});

	test("with no responses every option is 0%; with several choices each percentages may pass 100% together", () => {
		const none = mountResults(results([0, 0, 0], 0));
		expect(rows(none).map((row) => row.text().match(/\d+%/)?.[0])).toEqual(["0%", "0%", "0%"]);
		none.unmount();

		const multiple = mountResults(results([2, 2, 1], 2));
		expect(rows(multiple).map((row) => row.text().match(/\d+%/)?.[0])).toEqual(["100%", "100%", "50%"]);
		multiple.unmount();
	});

	test("counts are matched to options by id, and an option missing from the tally counts 0", () => {
		const wrapper = mountResults(results([4], 4, [uuid(12)]));

		expect(rows(wrapper).map(textOf)).toEqual([
			expect.stringMatching(/^Jupiter.*\b0\b.*\b0%/),
			expect.stringMatching(/^Mars.*\b4\b.*\b100%/),
			expect.stringMatching(/^Venus.*\b0\b.*\b0%/),
		]);
		wrapper.unmount();
	});
});
