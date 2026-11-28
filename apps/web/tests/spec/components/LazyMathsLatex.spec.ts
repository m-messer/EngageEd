import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h } from "vue";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";

// The question types' components load MathsLatex lazily, as they do RichText,
// because the registry brings every one of them into the student's pages and
// KaTeX would otherwise be in the join and waiting pages' chunk. Until it has
// loaded, or if it cannot load, the LaTeX shows as plain text.

const vuetify = createVuetify({ components, directives });

let mounted: VueWrapper | undefined;

afterEach(() => {
	mounted?.unmount();
	mounted = undefined;
	vi.doUnmock("../../../src/components/MathsLatex.vue");
	vi.resetModules();
});

/** Mounts it inside a host, as LazyRichText's spec does, and returns the element it renders. */
async function mountLazy(props: { latex: string, display?: boolean }, errorHandler?: (error: unknown) => void): Promise<() => Element> {
	const { LazyMathsLatex } = await import("../../../src/components/LazyMathsLatex");
	const host = defineComponent({ render: () => h("div", [h(LazyMathsLatex, { id: "maths", ...props })]) });
	mounted = mount(host, { global: { plugins: [vuetify], config: { errorHandler } }, attachTo: document.body });
	return () => mounted!.element.firstElementChild!;
}

describe("LazyMathsLatex", () => {
	test("shows the LaTeX as plain text at once, then the maths once MathsLatex has loaded", async () => {
		const rendered = await mountLazy({ latex: "\\frac{1}{2}" });

		expect(rendered().textContent).toBe("\\frac{1}{2}");
		expect(rendered().id).toBe("maths");
		await vi.waitFor(() => expect(rendered().querySelector(".katex")).not.toBeNull(), { timeout: 5_000, interval: 20 });
		expect(rendered().id).toBe("maths");
	});

	test("falls back to a div for display maths and a span otherwise", async () => {
		expect((await mountLazy({ latex: "x" }))().tagName).toBe("SPAN");
		mounted!.unmount();

		expect((await mountLazy({ latex: "x", display: true }))().tagName).toBe("DIV");
	});

	test("if MathsLatex fails to load, the LaTeX stays as plain text", async () => {
		vi.doMock("../../../src/components/MathsLatex.vue", () => {
			throw new Error("offline");
		});
		const failed = vi.fn();
		const rendered = await mountLazy({ latex: "x^2" }, failed);

		await vi.waitFor(() => expect(failed).toHaveBeenCalled(), { timeout: 5_000, interval: 20 });
		expect(rendered().textContent).toBe("x^2");
		expect(rendered().querySelector(".katex")).toBeNull();
	});
});
