import { mount } from "@vue/test-utils";
import { describe, expect, test } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import StudentWaiting from "../../../src/components/StudentWaiting.vue";

const vuetify = createVuetify({ components, directives });

function mountWaiting(props: { name: string, title: string, ended: boolean, liveUpdatesError?: string, inSlot?: boolean }) {
	return mount(StudentWaiting, { props, global: { plugins: [vuetify] } });
}

describe("StudentWaiting", () => {
	test("says who the student is in as and that they are waiting, in a polite live region", () => {
		const wrapper = mountWaiting({ name: "Sam", title: "Week 3 quiz", ended: false });

		expect(wrapper.get("h1").text()).toBe("You’re in as Sam");
		expect(wrapper.text()).toContain("Week 3 quiz");
		const status = wrapper.get("[role=status]");
		expect(status.attributes("aria-live")).toBe("polite");
		expect(status.text()).toMatch(/wait/i);
	});

	test("says the session has ended in the same live region", () => {
		const wrapper = mountWaiting({ name: "Sam", title: "Week 3 quiz", ended: true });

		expect(wrapper.get("[role=status]").text()).toMatch(/has ended/i);
		expect(wrapper.get("[role=status]").text()).not.toMatch(/wait/i);
	});

	test("says when live updates have stopped, while still live", () => {
		const wrapper = mountWaiting({ name: "Sam", title: "Week 3 quiz", ended: false, liveUpdatesError: "You have not joined this session." });

		expect(wrapper.get("[role=alert]").text()).toContain("You have not joined this session.");
	});

	test("while a Q&A slot is on screen it names the student and the session but does not ask them to wait", () => {
		const wrapper = mountWaiting({ name: "Sam", title: "Week 3 quiz", ended: false, inSlot: true });

		expect(wrapper.get("h1").text()).toBe("You’re in as Sam");
		expect(wrapper.text()).toContain("Week 3 quiz");
		expect(wrapper.text()).not.toMatch(/wait/i);
	});

	test("while a Q&A slot is on screen it still says when live updates have stopped", () => {
		const wrapper = mountWaiting({ name: "Sam", title: "Week 3 quiz", ended: false, liveUpdatesError: "Gone.", inSlot: true });

		expect(wrapper.get("[role=alert]").text()).toContain("Gone.");
	});
});
