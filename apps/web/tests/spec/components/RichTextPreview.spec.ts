import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import RichTextPreview from "../../../src/components/RichTextPreview.vue";

// The editor's live preview of question text: RichText inside a named group,
// shown once the author pauses and never for a blank field.

const vuetify = createVuetify({ components, directives });

let mounted: VueWrapper | undefined;

function mountPreview(props: { source: string, label: string, inline?: boolean }) {
	mounted = mount(RichTextPreview, { props, global: { plugins: [vuetify] }, attachTo: document.body });
	return mounted;
}

afterEach(() => {
	vi.useRealTimers();
	mounted?.unmount();
	mounted = undefined;
});

const group = () => document.querySelector<HTMLElement>("[role='group']");

describe("RichTextPreview", () => {
	test("shows the source it starts with at once, as a group with the given name", () => {
		mountPreview({ source: "Which planet?", label: "Preview of the question" });

		expect(group()?.getAttribute("aria-label")).toBe("Preview of the question");
		expect(group()?.textContent).toContain("Which planet?");
	});

	test("shows nothing for a blank source", () => {
		mountPreview({ source: "  \n ", label: "Preview of option 1", inline: true });

		expect(group()).toBeNull();
	});

	test("follows a changed source only once the author pauses", async () => {
		const wrapper = mountPreview({ source: "Which planet?", label: "Preview of the question" });
		vi.useFakeTimers();

		await wrapper.setProps({ source: "Which star?" });
		await vi.advanceTimersByTimeAsync(100);
		expect(group()?.textContent).toContain("Which planet?");

		await wrapper.setProps({ source: "Which moon?" });
		await vi.advanceTimersByTimeAsync(250);
		expect(group()?.textContent, "a keystroke restarts the wait").toContain("Which planet?");

		await vi.advanceTimersByTimeAsync(100);
		await flushPromises();
		expect(group()?.textContent).toContain("Which moon?");
	});

	test("goes once the source is cleared and the author pauses", async () => {
		const wrapper = mountPreview({ source: "Jupiter", label: "Preview of option 1", inline: true });
		vi.useFakeTimers();

		await wrapper.setProps({ source: "" });
		await vi.advanceTimersByTimeAsync(400);

		expect(group()).toBeNull();
	});
});
