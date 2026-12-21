import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import { h } from "vue";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";

// A student's page loads the host kit's code students use on joining, with
// every type's student components (ADR-015), so nothing is fetched while a
// question opens. MathLive
// and the highlighter are replaced here: MathLive never finishes loading, as
// on a connection that stalls, and the preload must not wait for it.

vi.mock("@/content/mathlive", () => ({ loadMathLive: vi.fn(() => new Promise<void>(() => {})) }));
vi.mock("@/content/highlighter", () => ({ preloadHighlighter: vi.fn(async () => undefined), highlightCode: vi.fn(async () => null) }));
vi.mock("@/content/speech", () => ({ speakMathml: vi.fn(async () => null) }));


const vuetify = createVuetify({ components, directives });

let wrapper: { unmount(): void } | undefined;

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	document.body.innerHTML = "";
});

describe("preloading the host kit", () => {
	test("starts MathLive and the highlighter loading, and does not wait for MathLive", async () => {
		vi.resetModules();
		const { preloadHostKit } = await import("../../../src/content/preload");
		const { loadMathLive } = await import("@/content/mathlive");
		const { preloadHighlighter } = await import("@/content/highlighter");

		await preloadHostKit();

		expect(loadMathLive).toHaveBeenCalledTimes(1);
		expect(preloadHighlighter).toHaveBeenCalledTimes(1);
	});

	test("loads none of the kit components only an instructor's views use, so they do not render at once", async () => {
		vi.resetModules();
		const { preloadQuestionTypes } = await import("../../../src/question-types");
		const { LazyGroupedResults, LazyRichTextPreview } = await import("../../../src/components/kitComponents");
		await preloadQuestionTypes();

		wrapper = mount({ render: () => [
			h(LazyGroupedResults, {
				results: { groups: [], otherCount: 0, checkingCount: 0, uncheckedCount: 0, responseCount: 0 },
				maxGroups: 5,
				idPrefix: "r",
			}),
			h(LazyRichTextPreview, { source: "Preview text", label: "Preview" }),
		] }, { global: { plugins: [vuetify] }, attachTo: document.body });

		expect(document.body.textContent, "GroupedResults was not preloaded").not.toContain("No answers yet.");
		expect(document.body.textContent, "RichTextPreview was not preloaded").not.toContain("Preview text");
	});

	test("a kit component it has loaded renders whole the moment it mounts", async () => {
		vi.resetModules();
		const { preloadHostKit } = await import("../../../src/content/preload");
		const { LazyMathsAnswerFeedback } = await import("../../../src/components/kitComponents");
		await preloadHostKit();

		wrapper = mount(LazyMathsAnswerFeedback, {
			props: { acceptedAnswers: ["2x+1"], checkFailed: true, idPrefix: "f" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});

		expect(document.body.textContent).toContain("Use the accepted answer below to check it yourself.");
	});

	test("the registry's preload loads the kit too, so a type's components find it loaded", async () => {
		vi.resetModules();
		const { preloadQuestionTypes } = await import("../../../src/question-types");
		const { loadMathLive } = await import("@/content/mathlive");
		const { LazyMathsAnswerFeedback } = await import("../../../src/components/kitComponents");

		await preloadQuestionTypes();

		expect(loadMathLive).toHaveBeenCalledTimes(1);
		wrapper = mount(LazyMathsAnswerFeedback, {
			props: { acceptedAnswers: ["2x+1"], checkFailed: true, idPrefix: "f" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
		expect(document.body.textContent).toContain("Use the accepted answer below to check it yourself.");
	});
});
