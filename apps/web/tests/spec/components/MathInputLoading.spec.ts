import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";

// MathLive is large, so MathInput loads it on first use rather than with the
// page (ADR-005, F12): a page without a maths question never pays for it.
// Here MathLive's module only arrives when the test releases it, so the time
// before it has loaded can be seen. In its own file because the module loads
// once per file.

const loading = vi.hoisted(() => {
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	class FakeMathfieldElement extends HTMLElement {
		static soundsDirectory: string | null = "https://cdn.example.org/mathlive/sounds";
		static fontsDirectory: string | null = "https://cdn.example.org/mathlive/fonts";
		value = "";
	}
	return { gate, release: () => release(), FakeMathfieldElement };
});

vi.mock("mathlive", async () => {
	await loading.gate;
	if (!customElements.get("math-field")) {
		customElements.define("math-field", loading.FakeMathfieldElement);
	}
	return { MathfieldElement: loading.FakeMathfieldElement };
});

const vuetify = createVuetify({ components, directives });

const promptId = "question-prompt";

let mounted: VueWrapper | undefined;
let prompt: HTMLElement | undefined;

afterEach(() => {
	mounted?.unmount();
	mounted = undefined;
	prompt?.remove();
	prompt = undefined;
});

/** Elements other than the prompt that are labelled by the prompt. */
function labelledByPrompt(): Element[] {
	return [...document.body.querySelectorAll("[aria-labelledby]")]
		.filter((element) => element.getAttribute("aria-labelledby")!.split(/\s+/).includes(promptId));
}

describe("MathInput while MathLive loads", () => {
	test("loads MathLive after the component, showing a labelled placeholder until then", async () => {
		// Importing the component must not wait for MathLive: a static import of it would hang here.
		const { default: MathInput } = await import("../../../src/components/MathInput.vue");
		prompt = document.createElement("p");
		prompt.id = promptId;
		prompt.textContent = "Simplify (x + 1)^2";
		document.body.append(prompt);
		mounted = mount(MathInput, {
			props: { modelValue: "x^2", labelledby: promptId },
			global: { plugins: [vuetify] },
			attachTo: document.body,
		});
		await flushPromises();

		expect(document.body.querySelector("math-field")).toBeNull();
		expect(labelledByPrompt().length).toBeGreaterThan(0);

		loading.release();
		await vi.waitFor(() => expect(document.body.querySelector("math-field")).not.toBeNull(), { timeout: 5_000, interval: 20 });
		const field = document.body.querySelector("math-field")!;
		expect(field.getAttribute("aria-labelledby")).toBe(promptId);
		expect(labelledByPrompt()).toEqual([field]);
	});
});
