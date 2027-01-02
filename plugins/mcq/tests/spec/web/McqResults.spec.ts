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

// F19 "presenter view": the projector draws these results before the answer
// is revealed, so the results take showCorrect (absent means true) and, when
// it is false, say nothing of which option is correct. A choice type's
// options are fixed, so it ignores the projector's groupLimit (ADR-017).

function mountWith(value: Results, extra: Record<string, unknown>) {
	return mount(McqResults, {
		props: { question, results: value, idPrefix: "r", ...extra },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
}

/** Whether the text, in any case, speaks of correctness. */
function saysCorrect(text: string): boolean {
	return text.toLowerCase().includes("correct");
}

/** The kinds of element in a row, each with its classes: what styles it. */
function stylingOf(row: Element): string[] {
	const kinds = new Set<string>();
	for (const element of row.querySelectorAll("*")) {
		kinds.add([element.tagName, ...[...element.classList].sort()].join("."));
	}
	return [...kinds].sort();
}

/** Every accessible label or title in the results that speaks of correctness. */
function correctnessLabels(root: Element): string[] {
	const labels: string[] = [];
	for (const element of root.querySelectorAll("*")) {
		for (const attribute of ["aria-label", "aria-description", "title", "alt"]) {
			const value = element.getAttribute(attribute);
			if (value !== null && saysCorrect(value)) {
				labels.push(value);
			}
		}
	}
	return labels;
}

describe("McqResults on the projector (F19)", () => {
	test("showCorrect false: no option says Correct, in text or to a screen reader", () => {
		const wrapper = mountWith(results([2, 1, 0], 3), { showCorrect: false });

		expect(saysCorrect(wrapper.element.textContent ?? "")).toBe(false);
		expect(correctnessLabels(wrapper.element)).toEqual([]);
		wrapper.unmount();
	});

	test("showCorrect false: no option has an icon or a chip the others lack", () => {
		const wrapper = mountWith(results([2, 1, 0], 3), { showCorrect: false });

		expect(wrapper.findAll(".v-icon")).toHaveLength(0);
		expect(wrapper.findAll(".v-chip")).toHaveLength(0);
		wrapper.unmount();
	});

	test("showCorrect false: the correct option is styled exactly as the others", () => {
		const wrapper = mountWith(results([2, 1, 0], 3), { showCorrect: false });
		const [jupiter, mars] = rows(wrapper);

		expect(stylingOf(jupiter.element)).toEqual(stylingOf(mars.element));
		wrapper.unmount();
	});

	test("showCorrect false: still a row per option with its count and percentage", () => {
		const wrapper = mountWith(results([2, 1, 0], 3), { showCorrect: false });

		expect(rows(wrapper).map(textOf)).toEqual([
			expect.stringMatching(/^Jupiter.*\b2\b.*\b67%/),
			expect.stringMatching(/^Mars.*\b1\b.*\b33%/),
			expect.stringMatching(/^Venus.*\b0\b.*\b0%/),
		]);
		wrapper.unmount();
	});

	test("showCorrect true: the correct option says Correct beside an icon, as on the instructor's page", () => {
		const wrapper = mountWith(results([1, 0, 0], 1), { showCorrect: true });
		const [jupiter, mars] = rows(wrapper);

		expect(jupiter.text()).toMatch(/\bCorrect\b/);
		expect(jupiter.find(".v-icon").exists()).toBe(true);
		expect(mars.text()).not.toMatch(/\bCorrect\b/);
		wrapper.unmount();
	});

	test("marks the correct option once showCorrect turns true, as when the instructor reveals the answer", async () => {
		const wrapper = mountWith(results([1, 0, 0], 1), { showCorrect: false });
		expect(saysCorrect(wrapper.element.textContent ?? "")).toBe(false);

		await wrapper.setProps({ showCorrect: true } as never);
		expect(rows(wrapper)[0].text()).toMatch(/\bCorrect\b/);
		wrapper.unmount();
	});

	test("ignores groupLimit: every option keeps its row", () => {
		const wrapper = mountWith(results([2, 1, 0], 3), { groupLimit: 1 });

		expect(rows(wrapper).map(textOf)).toEqual([
			expect.stringMatching(/^Jupiter/),
			expect.stringMatching(/^Mars/),
			expect.stringMatching(/^Venus/),
		]);
		wrapper.unmount();
	});
});
