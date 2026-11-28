import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import MathInput from "../../../src/components/MathInput.vue";

// If MathLive cannot load, on a dropped connection for instance, the student
// is told so in words instead of facing a box that never takes input. In its
// own file because the module loads once per file.

vi.mock("mathlive", () => {
	throw new Error("offline");
});

const vuetify = createVuetify({ components, directives });

let mounted: VueWrapper | undefined;

afterEach(() => {
	mounted?.unmount();
	mounted = undefined;
});

describe("MathInput when MathLive cannot load", () => {
	test("says so in an alert and keeps its labelled placeholder", async () => {
		const prompt = document.createElement("p");
		prompt.id = "question-prompt";
		document.body.append(prompt);
		mounted = mount(MathInput, {
			props: { modelValue: "", labelledby: "question-prompt" },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});

		await vi.waitFor(() => expect(mounted!.find("[role='alert']").exists()).toBe(true), { timeout: 5_000, interval: 20 });
		expect(mounted.find("[role='alert']").text()).toMatch(/could not load/i);
		expect(document.body.querySelector("math-field")).toBeNull();
		expect(document.body.querySelector("[aria-labelledby='question-prompt']")).not.toBeNull();
		prompt.remove();
	});
});
