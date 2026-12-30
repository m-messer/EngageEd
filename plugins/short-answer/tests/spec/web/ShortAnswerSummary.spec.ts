import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { createVuetify } from "vuetify";
import { plainText } from "../../support/accessibility.js";
import { HOSTILE_TEXTS, storedQuestion } from "../../support/fixtures.js";
import { withMarkedKit } from "../../support/hostKit.js";
import { instructorComponent, keep, place } from "../../support/web.js";

/*
 * A short answer question in the question list: its first accepted answer
 * as text and how many more there are, or "Poll" when it has none.
 */

async function mountSummary(acceptedAnswers: string[], kit = false) {
	const component = await instructorComponent("summary");
	return keep(
		mount(component, {
			props: { question: storedQuestion({ acceptedAnswers }), idPrefix: "short" } as Record<string, unknown>,
			global: { plugins: [createVuetify()], ...(kit ? withMarkedKit : {}) },
			attachTo: place(),
		}),
	);
}

describe("a short answer question's summary", () => {
	it("shows its only accepted answer and no count of more", async () => {
		const text = plainText((await mountSummary(["carbon dioxide"])).text());

		expect(text).toContain("carbon dioxide");
		expect(text).not.toContain("more");
		expect(text).not.toContain("Poll");
	});

	it("shows the first accepted answer and how many more there are", async () => {
		const text = plainText((await mountSummary(["carbon dioxide", "CO2", "co 2"])).text());

		expect(text).toContain("carbon dioxide");
		expect(text).not.toContain("co 2");
		expect(text).toContain("2 more");
	});

	it("counts one more as one", async () => {
		const text = plainText((await mountSummary(["carbon dioxide", "CO2"])).text());

		expect(text).toContain("1 more");
	});

	it("says Poll when there are no accepted answers", async () => {
		const text = plainText((await mountSummary([])).text());

		expect(text).toContain("Poll");
		expect(text).not.toContain("more");
	});

	it.each(HOSTILE_TEXTS)("shows %s literally", async (hostile) => {
		const wrapper = await mountSummary([hostile], true);

		expect(wrapper.text()).toContain(hostile);
		expect(wrapper.find("img").exists()).toBe(false);
		expect(wrapper.find("[data-kit]").exists()).toBe(false);
	});
});
