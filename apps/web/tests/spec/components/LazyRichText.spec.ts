import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h } from "vue";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";

// The student's pages load RichText lazily, so KaTeX and markdown-it stay out
// of the join and waiting pages' chunk. Until it has loaded, or if it cannot
// load, the question text shows as plain text rather than not at all.

const vuetify = createVuetify({ components, directives });

let mounted: VueWrapper | undefined;

afterEach(() => {
	mounted?.unmount();
	mounted = undefined;
	vi.doUnmock("../../../src/components/RichText.vue");
	vi.resetModules();
});

/**
 * Mounts it inside a host, as the pages use it: mounted as the wrapper's own
 * root, an async component's later render does not reach wrapper.element.
 * Returns the element it renders.
 */
async function mountLazy(props: { source: string, inline?: boolean }, errorHandler?: (error: unknown) => void): Promise<() => Element> {
	const { LazyRichText } = await import("../../../src/components/LazyRichText");
	const host = defineComponent({ render: () => h("div", { id: "host" }, [h(LazyRichText, props)]) });
	mounted = mount(host, { global: { plugins: [vuetify], config: { errorHandler } }, attachTo: document.body });
	return () => mounted!.element.firstElementChild!;
}

describe("LazyRichText", () => {
	test("shows the source as plain text at once, then the rendered text once RichText has loaded", async () => {
		const rendered = await mountLazy({ source: "Is $x = 2$?" });

		expect(rendered().textContent).toBe("Is $x = 2$?");
		expect(rendered().querySelector(".katex")).toBeNull();
		await vi.waitFor(() => expect(rendered().querySelector(".katex")).not.toBeNull(), { timeout: 5_000, interval: 20 });
	});

	test("an inline source falls back to a span, a prompt to a div that keeps its line breaks", async () => {
		const inline = await mountLazy({ source: "`code`", inline: true });
		expect(inline().tagName).toBe("SPAN");
		mounted!.unmount();

		const block = await mountLazy({ source: "One\nTwo" });
		expect(block().tagName).toBe("DIV");
		expect(block().classList).toContain("text-pre-wrap");
	});

	test("if RichText fails to load, the source stays as plain text", async () => {
		vi.doMock("../../../src/components/RichText.vue", () => {
			throw new Error("offline");
		});
		const failed = vi.fn();
		const rendered = await mountLazy({ source: "Is $x = 2$?" }, failed);

		await vi.waitFor(() => expect(failed).toHaveBeenCalled(), { timeout: 5_000, interval: 20 });
		expect(rendered().textContent).toBe("Is $x = 2$?");
		expect(rendered().querySelector(".katex")).toBeNull();
	});
});
