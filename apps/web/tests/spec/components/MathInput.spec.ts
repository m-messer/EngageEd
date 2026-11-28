import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import MathInput from "../../../src/components/MathInput.vue";

// MathInput is the maths answer box (ADR-005, F12): it wraps MathLive's
// <math-field>, which renders the maths as the student types and sends LaTeX.
// MathLive's custom element does not run in jsdom, so a minimal stand-in takes
// its place; these tests check the wrapper's side of the contract: what it
// sets on the element, what it emits, and that MathLive is set up with its
// sounds off and no fonts from a remote server. The stand-in starts with
// remote defaults, so only a wrapper that sets them passes. The browser
// behaviour (typing, the phone's maths keyboard) is for the Playwright spec of
// the maths question type.

const fake = vi.hoisted(() => {
	/** A remote default the wrapper must replace. */
	const remoteSounds = "https://cdn.example.org/mathlive/sounds";
	const remoteFonts = "https://cdn.example.org/mathlive/fonts";

	/**
	 * A stand-in for MathfieldElement: a value property, and the properties
	 * MathLive reflects to attributes (read-only and the virtual keyboard
	 * policy), with its static sound and font settings.
	 */
	class FakeMathfieldElement extends HTMLElement {
		static soundsDirectory: string | null = remoteSounds;
		static fontsDirectory: string | null = remoteFonts;
		static keypressSound: unknown = "keypress.wav";
		static plopSound: unknown = "plop.wav";

		private currentValue = "";

		get value(): string {
			return this.currentValue;
		}

		set value(latex: string) {
			this.currentValue = latex;
		}

		get readOnly(): boolean {
			return this.hasAttribute("read-only");
		}

		set readOnly(readOnly: boolean) {
			this.toggleAttribute("read-only", Boolean(readOnly));
		}

		get mathVirtualKeyboardPolicy(): string {
			return this.getAttribute("math-virtual-keyboard-policy") ?? "auto";
		}

		set mathVirtualKeyboardPolicy(policy: string) {
			this.setAttribute("math-virtual-keyboard-policy", policy);
		}
	}

	return { FakeMathfieldElement, remoteSounds, remoteFonts };
});

// MathLive defines <math-field> when it is imported, as the real module does.
vi.mock("mathlive", () => {
	if (!customElements.get("math-field")) {
		customElements.define("math-field", fake.FakeMathfieldElement);
	}
	return { MathfieldElement: fake.FakeMathfieldElement };
});

const vuetify = createVuetify({ components, directives });

const promptId = "question-prompt";

let mounted: VueWrapper | undefined;
let prompt: HTMLElement | undefined;

/** Mounts it with a prompt in the page for it to be labelled by, as the student's question does. */
function mountMathInput(props: Record<string, unknown> = {}) {
	prompt = document.createElement("p");
	prompt.id = promptId;
	prompt.textContent = "Simplify (x + 1)^2";
	document.body.append(prompt);
	mounted = mount(MathInput, {
		props: { modelValue: "", labelledby: promptId, ...props },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	return mounted;
}

type FakeField = InstanceType<typeof fake.FakeMathfieldElement>;

/** Waits for MathLive to load and the wrapper to render its element. */
async function mathField(): Promise<FakeField> {
	await vi.waitFor(() => expect(document.body.querySelector("math-field")).not.toBeNull(), { timeout: 5_000, interval: 20 });
	return document.body.querySelector("math-field") as FakeField;
}

afterEach(() => {
	mounted?.unmount();
	mounted = undefined;
	prompt?.remove();
	prompt = undefined;
});

describe("MathInput", () => {
	test("renders MathLive's math-field labelled by the element it is given", async () => {
		mountMathInput();

		const field = await mathField();
		expect(field).toBeInstanceOf(fake.FakeMathfieldElement);
		expect(field.getAttribute("aria-labelledby")).toBe(promptId);
		expect(document.getElementById(field.getAttribute("aria-labelledby")!)?.textContent).toBe("Simplify (x + 1)^2");
	});

	test("lets the phone show its maths keyboard when the field has focus", async () => {
		mountMathInput();

		const field = await mathField();
		expect(field.getAttribute("math-virtual-keyboard-policy")).toBe("auto");
	});

	test("shows the LaTeX it is given", async () => {
		mountMathInput({ modelValue: "x^2+2x+1" });

		const field = await mathField();
		expect(field.value).toBe("x^2+2x+1");
	});

	test("shows a new value when the model changes", async () => {
		const wrapper = mountMathInput({ modelValue: "x" });
		const field = await mathField();

		await wrapper.setProps({ modelValue: "\\frac{1}{2}" });
		await flushPromises();
		expect(field.value).toBe("\\frac{1}{2}");
	});

	test("emits the field's LaTeX on every input", async () => {
		const wrapper = mountMathInput();
		const field = await mathField();

		field.value = "x^2";
		field.dispatchEvent(new Event("input", { bubbles: true }));
		field.value = "x^2+1";
		field.dispatchEvent(new Event("input", { bubbles: true }));
		await flushPromises();
		expect(wrapper.emitted("update:modelValue")).toEqual([["x^2"], ["x^2+1"]]);
	});

	test("is editable by default", async () => {
		mountMathInput();

		const field = await mathField();
		expect(field.readOnly).toBe(false);
	});

	test("is read-only when it shows an answer already sent", async () => {
		mountMathInput({ modelValue: "x^2", readonly: true });

		const field = await mathField();
		expect(field.readOnly).toBe(true);
		expect(field.getAttribute("aria-labelledby")).toBe(promptId);
		expect(field.value).toBe("x^2");
	});

	test("becomes read-only and editable again as the prop changes", async () => {
		const wrapper = mountMathInput({ modelValue: "x^2" });
		const field = await mathField();

		await wrapper.setProps({ readonly: true });
		await flushPromises();
		expect(field.readOnly).toBe(true);
		await wrapper.setProps({ readonly: false });
		await flushPromises();
		expect(field.readOnly).toBe(false);
	});

	test("turns MathLive's sounds off", async () => {
		mountMathInput();
		await mathField();

		const { FakeMathfieldElement } = fake;
		const soundsOff = FakeMathfieldElement.soundsDirectory === null
			|| (FakeMathfieldElement.keypressSound === null && FakeMathfieldElement.plopSound === null);
		expect(soundsOff).toBe(true);
	});

	test("never has MathLive fetch its fonts from a remote server", async () => {
		mountMathInput();
		await mathField();

		const fontsDirectory = fake.FakeMathfieldElement.fontsDirectory;
		expect(fontsDirectory).not.toBe(fake.remoteFonts);
		if (fontsDirectory !== null) {
			expect(fontsDirectory).not.toMatch(/^([a-z][a-z0-9+.-]*:)?\/\//i);
		}
	});
});
