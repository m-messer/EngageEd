import { mount } from "@vue/test-utils";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import { defineComponent, h, type PropType } from "vue";
import QuestionResults from "../../../src/components/QuestionResults.vue";
import { registerQuestionType } from "../../../src/question-types";
import { fakeWebPlugin, instructorComponents } from "../../fakePlugins";
import { settle } from "../../questions";
import { mcqQuestion, uuid } from "../../questionFixtures";

// The shell shows any type's results through the registry: a type it has
// never seen, registered here and nowhere else, renders with its own
// component, which the shell gets from the type's instructor loader (ADR-015).

const vuetify = createVuetify({ components, directives });

const SCALE_TYPE = "org.example.scale";

interface ScaleResults { sessionId: string, questionId: string, version: number, responseCount: number, type: typeof SCALE_TYPE, mean: number }

const ScaleResultsView = defineComponent({
	props: {
		question: { type: Object as PropType<{ prompt: string }>, required: true },
		results: { type: Object as PropType<ScaleResults>, required: true },
		idPrefix: { type: String, required: true },
	},
	setup: (props) => () => h("p", { id: `${props.idPrefix}-mean` }, `Mean for ${props.question.prompt}: ${props.results.mean}`),
});

let unregister: () => void;

beforeAll(() => {
	// Only `results` matters here.
	unregister = registerQuestionType(fakeWebPlugin(SCALE_TYPE, { loadInstructorComponents: async () => instructorComponents({ results: ScaleResultsView }) }, "Scale"));
});

afterAll(() => unregister());

const scaleQuestion = { ...mcqQuestion(2), type: SCALE_TYPE, prompt: "How hard was it?", content: {} };
const scaleResults = (responseCount: number): ScaleResults => ({ sessionId: uuid(900), questionId: scaleQuestion.id, version: 1, responseCount, type: SCALE_TYPE, mean: 3.5 });

/** Mounts the shell and lets the type's components load. */
async function mountShell(props: Record<string, unknown>) {
	const wrapper = mount(QuestionResults, {
		props: { question: scaleQuestion, number: 2, open: true, results: null, loading: false, error: "", ...props },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	await settle();
	return wrapper;
}

const region = (wrapper: Awaited<ReturnType<typeof mountShell>>) => wrapper.get("section");
const nameOf = (el: Element) => document.getElementById(el.getAttribute("aria-labelledby") ?? "")?.textContent?.trim();

describe("QuestionResults", () => {
	test("a section named Results, saying which question and whether it is open, with the type's own results component", async () => {
		const wrapper = await mountShell({ results: scaleResults(4) });

		expect(nameOf(region(wrapper).element)).toMatch(/^Results\b/);
		expect(region(wrapper).text()).toContain("Question 2");
		expect(region(wrapper).text()).toContain("How hard was it?");
		expect(region(wrapper).text()).toMatch(/Open now/);
		expect(wrapper.get("#question-results-mean").text()).toBe("Mean for How hard was it?: 3.5");
		wrapper.unmount();
	});

	test("a closed question says so", async () => {
		const wrapper = await mountShell({ results: scaleResults(4), open: false });

		expect(region(wrapper).text()).toMatch(/\bClosed\b/);
		expect(region(wrapper).text()).not.toMatch(/Open now/);
		wrapper.unmount();
	});

	test("counts the responses in words: 0 responses, 1 response, 2 responses", async () => {
		for (const [count, phrase] of [[0, "0 responses"], [1, "1 response"], [2, "2 responses"]] as const) {
			const wrapper = await mountShell({ results: scaleResults(count) });
			expect(wrapper.get("#question-results-count").text()).toBe(phrase);
			wrapper.unmount();
		}
	});

	test("while the first results load it says so, and shows no count", async () => {
		const wrapper = await mountShell({ loading: true });

		expect(wrapper.get("[role=status]").text()).toMatch(/Loading the results/);
		expect(wrapper.find("#question-results-count").exists()).toBe(false);
		wrapper.unmount();
	});

	test("a failed fetch shows its message with Try again, which asks to retry; results held still show", async () => {
		const wrapper = await mountShell({ results: scaleResults(1), error: "The service is unavailable." });

		expect(wrapper.get(".v-alert").text()).toContain("The service is unavailable.");
		expect(wrapper.find("#question-results-mean").exists()).toBe(true);
		await wrapper.get("#question-results-retry").trigger("click");
		expect(wrapper.emitted("retry")).toHaveLength(1);
		wrapper.unmount();
	});

	test("a type this app cannot show results for says so", async () => {
		const wrapper = await mountShell({ question: { ...scaleQuestion, type: "org.example.essay" }, results: { ...scaleResults(1), type: "org.example.essay" } });

		expect(region(wrapper).text()).toMatch(/cannot be shown/);
		wrapper.unmount();
	});
});

describe("QuestionResults, when the type's results cannot be shown (F7)", () => {
	const BROKEN_TYPE = "org.example.broken-results";

	test("a type whose components fail to load says so in an alert", async () => {
		const removeBroken = registerQuestionType(fakeWebPlugin(BROKEN_TYPE, {
			loadInstructorComponents: async () => {
				throw new Error("Failed to fetch dynamically imported module");
			},
		}, "Broken"));
		try {
			const question = { ...scaleQuestion, type: BROKEN_TYPE };
			const wrapper = await mountShell({ question, results: { ...scaleResults(2), type: BROKEN_TYPE } });

			const alerts = [...document.querySelectorAll("[role=alert]")].map((element) => element.textContent?.trim());
			expect(alerts).toContain("The results could not be shown. Reload the page to try again.");
			wrapper.unmount();
		} finally {
			removeBroken();
		}
	});

	test("a type this app does not have says so in a status region", async () => {
		const question = { ...scaleQuestion, type: "org.example.hologram" };
		const wrapper = await mountShell({ question, results: { ...scaleResults(2), type: "org.example.hologram" } });

		const statuses = [...document.querySelectorAll("[role=status]")].map((element) => element.textContent?.trim());
		expect(statuses).toContain("Results for this question type cannot be shown.");
		wrapper.unmount();
	});
});
