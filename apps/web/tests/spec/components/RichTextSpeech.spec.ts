import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import RichText from "../../../src/components/RichText.vue";
import { speakMathml } from "@/content/speech";

// RichText names each formula with its spoken English (ADR-005), because a
// browser flattens MathML into "1 2" when it names a control and axe finds no
// name at all. The engine is a stand-in here; speech.spec.ts tests the real one.

vi.mock("@/content/speech", () => ({ speakMathml: vi.fn() }));

const speak = vi.mocked(speakMathml);

const vuetify = createVuetify({ components, directives });

let mounted: VueWrapper | undefined;

function mountRichText(props: { source: string, inline?: boolean }) {
	mounted = mount(RichText, { props, global: { plugins: [vuetify] }, attachTo: document.body });
	return mounted;
}

/** The stand-in speaks a formula by naming the first number or identifier in it. */
function speechFor(mathml: string): string {
	const token = mathml.match(/<m[ni][^>]*>([^<]+)</)?.[1] ?? "?";
	return `spoken ${token}`;
}

/** A promise and the function that settles it, so a test can choose when speech arrives. */
function deferred<Value>() {
	let resolve: (value: Value) => void = () => {};
	const promise = new Promise<Value>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

function labels(wrapper: VueWrapper): Array<string | null> {
	return [...wrapper.element.querySelectorAll(".katex-mathml math")].map((math) => math.getAttribute("aria-label"));
}

beforeEach(() => {
	speak.mockImplementation(async (mathml) => speechFor(mathml));
});

afterEach(() => {
	mounted?.unmount();
	mounted = undefined;
});

describe("RichText's spoken maths", () => {
	test("labels inline maths with its speech", async () => {
		const wrapper = mountRichText({ source: "Is $y$ odd?", inline: true });

		await flushPromises();
		expect(labels(wrapper)).toEqual(["spoken y"]);
	});

	test("labels display maths with its speech", async () => {
		const wrapper = mountRichText({ source: "Solve\n\n$$z = 4$$" });

		await flushPromises();
		expect(wrapper.find(".katex-display").exists()).toBe(true);
		expect(labels(wrapper)).toEqual(["spoken z"]);
	});

	// The answer group is named by the prompt, and a box's label replaces its
	// content in that name, so "Equation" alone would hide the formula.
	test("names a display formula's scroll box with its speech", async () => {
		const wrapper = mountRichText({ source: "Which value satisfies\n\n$$z = 4$$" });

		await flushPromises();
		expect(wrapper.find(".rich-text-scroll").attributes("aria-label")).toBe("Equation: spoken z");
	});

	test("keeps a display formula's scroll box named Equation until speech arrives", async () => {
		const speech = deferred<string | null>();
		speak.mockImplementationOnce(() => speech.promise);
		const wrapper = mountRichText({ source: "$$z = 4$$" });

		await flushPromises();
		expect(wrapper.find(".rich-text-scroll").attributes("aria-label")).toBe("Equation");
		speech.resolve("spoken z");
		await flushPromises();
		expect(wrapper.find(".rich-text-scroll").attributes("aria-label")).toBe("Equation: spoken z");
	});

	test("keeps a display formula's scroll box named Equation when the engine cannot speak", async () => {
		speak.mockResolvedValue(null);
		const wrapper = mountRichText({ source: "$$z = 4$$" });

		await flushPromises();
		expect(wrapper.find(".rich-text-scroll").attributes("aria-label")).toBe("Equation");
	});

	test("leaves a code block's scroll box named Code", async () => {
		const wrapper = mountRichText({ source: "Is $y$ odd?\n\n```\nprint(y)\n```" });

		await flushPromises();
		expect(wrapper.find(".rich-text-scroll").attributes("aria-label")).toBe("Code");
	});

	test("labels each formula with its own speech", async () => {
		const wrapper = mountRichText({ source: "From $a$ to $b$" });

		await flushPromises();
		expect(labels(wrapper)).toEqual(["spoken a", "spoken b"]);
	});

	test("hands the engine the formula as well-formed MathML", async () => {
		mountRichText({ source: "$\\frac12$" });

		await flushPromises();
		const mathml = speak.mock.calls[0][0];
		expect(mathml).toMatch(/^<math[^>]*xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML"/);
		expect(new DOMParser().parseFromString(mathml, "application/xml").getElementsByTagName("parsererror")).toHaveLength(0);
		expect(mathml).toContain("<mfrac>");
	});

	test("leaves the label off when the engine cannot speak", async () => {
		speak.mockResolvedValue(null);
		const wrapper = mountRichText({ source: "Is $y$ odd?" });

		await flushPromises();
		expect(labels(wrapper)).toEqual([null]);
	});

	test("does not load the engine for text without maths", async () => {
		mountRichText({ source: "No **maths** here, and `code` is not maths." });

		await flushPromises();
		expect(speak).not.toHaveBeenCalled();
	});

	describe("when the source changes", () => {
		test("labels the new maths", async () => {
			const wrapper = mountRichText({ source: "First $a$" });
			await flushPromises();

			await wrapper.setProps({ source: "Then $b$" });
			await flushPromises();
			expect(labels(wrapper)).toEqual(["spoken b"]);
		});

		test("drops speech that arrives after the source has changed", async () => {
			const first = deferred<string | null>();
			speak.mockImplementationOnce(() => first.promise);
			const wrapper = mountRichText({ source: "First $a$" });
			await flushPromises();

			await wrapper.setProps({ source: "Then $b$" });
			await flushPromises();
			first.resolve("spoken a, too late");
			await flushPromises();
			expect(labels(wrapper)).toEqual(["spoken b"]);
		});

		test("drops stale speech even when the new source renders the same formula", async () => {
			const first = deferred<string | null>();
			speak.mockImplementationOnce(() => first.promise);
			const wrapper = mountRichText({ source: "First $a$" });
			await flushPromises();

			await wrapper.setProps({ source: "Again $a$" });
			await flushPromises();
			first.resolve("stale");
			await flushPromises();
			expect(labels(wrapper)).toEqual(["spoken a"]);
		});
	});
});
