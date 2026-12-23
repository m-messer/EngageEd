import type { McqAnswer as Answer, McqStudentQuestion } from "../../../src/index.js";
import { mount } from "@vue/test-utils";
import { describe, expect, test } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import McqAnswer from "../../../src/components/McqAnswer.vue";
import { uuid } from "../../support/fixtures.js";

const vuetify = createVuetify({ components, directives });

function question(allowMultiple: boolean): McqStudentQuestion {
	return {
		id: uuid(1),
		type: "io.github.m-messer.engageed.mcq",
		prompt: "Pick",
		content: { allowMultiple, options: [{ id: uuid(11), text: "Red" }, { id: uuid(12), text: "Blue" }] },
	};
}

function mountAnswer(allowMultiple: boolean, optionIds: string[] = [], disabled = false) {
	return mount(McqAnswer, {
		props: { question: question(allowMultiple), idPrefix: "q", disabled, modelValue: { type: "io.github.m-messer.engageed.mcq", optionIds } as Answer },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
}

const emitted = (wrapper: ReturnType<typeof mountAnswer>) => wrapper.emitted("update:modelValue")?.map(([value]) => value);
const labelOf = (input: HTMLInputElement) => input.labels?.[0]?.textContent?.trim();

describe("McqAnswer", () => {
	test("single choice: a radio per option in a radiogroup named by the prompt; choosing one emits it alone", async () => {
		const wrapper = mountAnswer(false);
		const radios = wrapper.findAll<HTMLInputElement>("input[type=radio]").map((r) => r.element);

		expect(radios.map(labelOf)).toEqual(["Red", "Blue"]);
		expect(new Set(radios.map((r) => r.name)).size).toBe(1);
		expect(wrapper.get("[role=radiogroup]").attributes("aria-labelledby")).toBe("q-prompt");
		await wrapper.findAll("input[type=radio]")[1].setValue(true);
		expect(emitted(wrapper)).toEqual([{ type: "io.github.m-messer.engageed.mcq", optionIds: [uuid(12)] }]);
		wrapper.unmount();
	});

	test("single choice shows the chosen option checked", () => {
		const wrapper = mountAnswer(false, [uuid(12)]);
		expect(wrapper.findAll<HTMLInputElement>("input[type=radio]").map((r) => r.element.checked)).toEqual([false, true]);
		wrapper.unmount();
	});

	test("allowMultiple: checkboxes in a fieldset named by the prompt and \"Select all that apply\"; ticking adds to the answer", async () => {
		const wrapper = mountAnswer(true, [uuid(11)]);
		const boxes = wrapper.findAll<HTMLInputElement>("input[type=checkbox]");

		expect(boxes.map((b) => labelOf(b.element))).toEqual(["Red", "Blue"]);
		expect(boxes.map((b) => b.element.checked)).toEqual([true, false]);
		const fieldset = wrapper.get("fieldset");
		const labelledBy = fieldset.attributes("aria-labelledby")!.split(" ");
		expect(labelledBy[0]).toBe("q-prompt");
		expect(document.getElementById(labelledBy[1])?.textContent).toBe("Select all that apply");
		await boxes[1].setValue(true);
		expect(emitted(wrapper)).toEqual([{ type: "io.github.m-messer.engageed.mcq", optionIds: [uuid(11), uuid(12)] }]);
		wrapper.unmount();
	});

	test("disabled disables every option", () => {
		for (const multiple of [false, true]) {
			const wrapper = mountAnswer(multiple, [], true);
			const inputs = wrapper.findAll<HTMLInputElement>("input");
			expect(inputs.length).toBe(2);
			expect(inputs.every((i) => i.element.disabled)).toBe(true);
			wrapper.unmount();
		}
	});
});
