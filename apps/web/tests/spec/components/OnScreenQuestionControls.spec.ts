import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, test } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import OnScreenQuestionControls from "../../../src/components/OnScreenQuestionControls.vue";

// The instructor's controls for the question on students' screens (ADR-011):
// what phase it is in, said in text, and the moves that phase allows.

const vuetify = createVuetify({ components, directives });

let wrapper: VueWrapper | undefined;

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

function mountControls(props: Record<string, unknown>) {
	wrapper = mount(OnScreenQuestionControls, {
		props: { phase: "open", answerRevealed: false, disabled: false, ...props },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	return wrapper;
}

function buttonNames(): string[] {
	return [...document.querySelectorAll("button")].map((button) => button.textContent?.trim() ?? "");
}

describe("the on-screen question's controls", () => {
	test("while open: says \"Open now\" and offers only Close question, which emits close", async () => {
		const controls = mountControls({ phase: "open" });

		expect(controls.text()).toContain("Open now");
		expect(controls.text()).not.toContain("Closed");
		expect(buttonNames()).toEqual(["Close question"]);

		await controls.get("#close-question").trigger("click");
		expect(controls.emitted("close")).toHaveLength(1);
	});

	test("while closed and hidden: says \"Closed\", offers Reveal answer and Clear question", async () => {
		const controls = mountControls({ phase: "closed" });

		expect(controls.get("#question-phase").text()).toBe("Closed");
		expect(controls.find("#answer-revealed").exists()).toBe(false);
		expect(buttonNames()).toEqual(["Reveal answer", "Clear question"]);

		await controls.get("#reveal-answer").trigger("click");
		expect(controls.emitted("reveal")).toEqual([[true]]);
		await controls.get("#clear-question").trigger("click");
		expect(controls.emitted("clear")).toHaveLength(1);
	});

	test("while closed and revealed: says \"Answer revealed\" too, and offers Hide answer instead", async () => {
		const controls = mountControls({ phase: "closed", answerRevealed: true });

		expect(controls.get("#question-phase").text()).toBe("Closed");
		expect(controls.get("#answer-revealed").text()).toBe("Answer revealed");
		expect(buttonNames()).toEqual(["Hide answer", "Clear question"]);

		await controls.get("#hide-answer").trigger("click");
		expect(controls.emitted("reveal")).toEqual([[false]]);
	});

	test("disabled, every button is disabled", () => {
		mountControls({ phase: "closed", disabled: true });

		expect([...document.querySelectorAll("button")].every((button) => button.disabled)).toBe(true);
	});

	test("a Q&A slot says \"Q&A open now\" and offers only Clear question, whatever the phase", async () => {
		for (const phase of ["open", "closed"]) {
			const controls = mountControls({ phase, slot: true });

			expect(controls.text()).toContain("Q&A open now");
			expect(controls.text()).not.toContain("Closed");
			expect(buttonNames()).toEqual(["Clear question"]);

			await controls.get("#clear-question").trigger("click");
			expect(controls.emitted("clear")).toEqual([[]]);
			wrapper?.unmount();
		}
	});
});
