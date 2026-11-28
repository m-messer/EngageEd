import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import MathsLatex from "../../../src/components/MathsLatex.vue";
import { speakMathml } from "@/content/speech";

// MathsLatex shows LaTeX a student or an instructor entered with the maths
// input (ADR-005, F12). It is maths, never Markdown: the whole string is one
// KaTeX expression, with trust off and the same limits as question text, and
// the HTML is sanitised. Student maths is shown to the whole room, so nothing
// in it may become HTML, a link or a request. The speech engine is a stand-in
// here; speech.spec.ts tests the real one.

vi.mock("@/content/speech", () => ({ speakMathml: vi.fn() }));

const speak = vi.mocked(speakMathml);

const vuetify = createVuetify({ components, directives });

let mounted: VueWrapper | undefined;

function mountMaths(props: { latex: string, display?: boolean }) {
	mounted = mount(MathsLatex, { props, global: { plugins: [vuetify] }, attachTo: document.body });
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
	return [...wrapper.element.querySelectorAll("math")].map((math) => math.getAttribute("aria-label"));
}

beforeEach(() => {
	speak.mockImplementation(async (mathml) => speechFor(mathml));
});

afterEach(() => {
	mounted?.unmount();
	mounted = undefined;
});

describe("MathsLatex", () => {
	test("renders LaTeX as maths with KaTeX, in HTML and MathML", () => {
		const wrapper = mountMaths({ latex: "\\frac{1}{2}" });

		expect(wrapper.findAll(".katex")).toHaveLength(1);
		expect(wrapper.find(".katex-html").exists()).toBe(true);
		expect(wrapper.find("math mfrac").exists()).toBe(true);
	});

	test("renders inline unless display is asked for", async () => {
		const wrapper = mountMaths({ latex: "x^2" });
		expect(wrapper.find(".katex-display").exists()).toBe(false);

		await wrapper.setProps({ display: true });
		expect(wrapper.find(".katex-display").exists()).toBe(true);
	});

	test("renders the new LaTeX when it changes", async () => {
		const wrapper = mountMaths({ latex: "\\frac{1}{2}" });

		await wrapper.setProps({ latex: "\\sqrt{2}" });
		expect(wrapper.find("math mfrac").exists()).toBe(false);
		expect(wrapper.find("math msqrt").exists()).toBe(true);
	});

	test("treats the whole string as one expression, never as Markdown", () => {
		const wrapper = mountMaths({ latex: "*a* + [x](https://example.org) + `b` + **c**" });

		expect(wrapper.findAll(".katex")).toHaveLength(1);
		expect(wrapper.find("em").exists()).toBe(false);
		expect(wrapper.find("strong").exists()).toBe(false);
		expect(wrapper.find("code").exists()).toBe(false);
		expect(wrapper.find("a").exists()).toBe(false);
	});

	test("keeps the TeX source out of the MathML, where it would be read as stray text", () => {
		const wrapper = mountMaths({ latex: "x^2" });

		expect(wrapper.find("annotation").exists()).toBe(false);
		expect(wrapper.find("math").text()).not.toContain("x^2");
	});

	describe("an invalid expression", () => {
		test("shows its source marked as invalid in words instead of throwing", () => {
			const wrapper = mountMaths({ latex: "\\frac{1}{" });

			expect(wrapper.find(".katex-error").exists()).toBe(true);
			expect(wrapper.text()).toContain("\\frac{1}{");
			expect(wrapper.text()).toMatch(/invalid/i);
		});

		test("stops a macro that expands forever", () => {
			const wrapper = mountMaths({ latex: "\\def\\a{\\a}\\a" });

			expect(wrapper.find(".katex-error").exists()).toBe(true);
			expect(wrapper.text()).toMatch(/invalid/i);
		});
	});

	describe("what a student types is never HTML, a link or a request", () => {
		test("raw HTML in text stays text", () => {
			const wrapper = mountMaths({ latex: "\\text{<img src=x onerror=alert(1)>}" });

			expect(wrapper.find("img").exists()).toBe(false);
			expect(wrapper.find("[onerror]").exists()).toBe(false);
			// KaTeX sets the spaces in text as no-break spaces.
			expect(wrapper.text().replace(/\u00a0/g, " ")).toContain("<img src=x onerror=alert(1)>");
		});

		test("a script tag stays text", () => {
			const wrapper = mountMaths({ latex: "\\text{<script>alert(1)</script>}" });

			expect(wrapper.find("script").exists()).toBe(false);
		});

		test("\\href makes no link", () => {
			const wrapper = mountMaths({ latex: "\\href{javascript:alert(1)}{x}" });

			expect(wrapper.find("a").exists()).toBe(false);
			expect(wrapper.find("[href]").exists()).toBe(false);
		});

		test("\\url makes no link", () => {
			const wrapper = mountMaths({ latex: "\\url{https://example.org}" });

			expect(wrapper.find("a").exists()).toBe(false);
		});

		test("\\includegraphics makes no image", () => {
			const wrapper = mountMaths({ latex: "\\includegraphics{https://example.org/tracker.png}" });

			expect(wrapper.find("img").exists()).toBe(false);
			expect(wrapper.find("[src]").exists()).toBe(false);
		});

		test("\\htmlId and \\htmlClass set no attributes", () => {
			const wrapper = mountMaths({ latex: "\\htmlId{injected}{x} \\htmlClass{injected-class}{y}" });

			expect(document.getElementById("injected")).toBeNull();
			expect(wrapper.find(".injected-class").exists()).toBe(false);
		});

		test("a size beyond the limit is capped, so it cannot stretch the page", () => {
			const wrapper = mountMaths({ latex: "\\rule{1000em}{1em}" });

			expect(wrapper.html()).not.toContain("1000em");
		});
	});

	describe("its spoken label", () => {
		test("labels the maths with its speech", async () => {
			const wrapper = mountMaths({ latex: "y^2" });

			await flushPromises();
			expect(labels(wrapper)).toEqual(["spoken y"]);
		});

		test("labels display maths too", async () => {
			const wrapper = mountMaths({ latex: "z = 4", display: true });

			await flushPromises();
			expect(labels(wrapper)).toEqual(["spoken z"]);
		});

		test("hands the engine the formula as well-formed MathML", async () => {
			mountMaths({ latex: "\\frac12" });

			await flushPromises();
			const mathml = speak.mock.calls[0][0];
			expect(mathml).toMatch(/^<math[^>]*xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML"/);
			expect(new DOMParser().parseFromString(mathml, "application/xml").getElementsByTagName("parsererror")).toHaveLength(0);
			expect(mathml).toContain("<mfrac>");
		});

		test("leaves the label off when the engine cannot speak", async () => {
			speak.mockResolvedValue(null);
			const wrapper = mountMaths({ latex: "y^2" });

			await flushPromises();
			expect(labels(wrapper)).toEqual([null]);
		});

		test("labels the new maths when the LaTeX changes", async () => {
			const wrapper = mountMaths({ latex: "a" });
			await flushPromises();

			await wrapper.setProps({ latex: "b" });
			await flushPromises();
			expect(labels(wrapper)).toEqual(["spoken b"]);
		});

		test("drops speech that arrives after the LaTeX has changed", async () => {
			const first = deferred<string | null>();
			speak.mockImplementationOnce(() => first.promise);
			const wrapper = mountMaths({ latex: "a" });
			await flushPromises();

			await wrapper.setProps({ latex: "b" });
			await flushPromises();
			first.resolve("spoken a, too late");
			await flushPromises();
			expect(labels(wrapper)).toEqual(["spoken b"]);
		});
	});

	describe("empty LaTeX", () => {
		test.each(["", "   "])("renders nothing for %j and asks the engine for nothing", async (latex) => {
			const wrapper = mountMaths({ latex });

			await flushPromises();
			expect(wrapper.find(".katex").exists()).toBe(false);
			expect(wrapper.find(".katex-error").exists()).toBe(false);
			expect(wrapper.text()).toBe("");
			expect(speak).not.toHaveBeenCalled();
		});
	});
});
