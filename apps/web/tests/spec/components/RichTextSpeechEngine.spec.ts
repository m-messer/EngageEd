import { mount } from "@vue/test-utils";
import { describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import RichText from "../../../src/components/RichText.vue";

// RichText with the real Speech Rule Engine: an MCQ option made only of maths
// is named by its spoken English. The engine's first load in jsdom takes
// several seconds, so this test waits longer than the default.

const vuetify = createVuetify({ components, directives });

describe("RichText with Speech Rule Engine", () => {
	test("names an option of maths alone by its spoken English", async () => {
		const wrapper = mount(RichText, { props: { source: "$\\frac12$", inline: true }, global: { plugins: [vuetify] }, attachTo: document.body });

		await vi.waitFor(() => {
			expect(wrapper.element.querySelector(".katex-mathml math")?.getAttribute("aria-label")).toBe("one half");
		}, { timeout: 25_000, interval: 50 });
		wrapper.unmount();
	}, 30_000);
});
