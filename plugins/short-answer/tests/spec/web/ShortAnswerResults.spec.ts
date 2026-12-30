import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import { nextTick } from "vue";
import { createVuetify } from "vuetify";
import { nameOf, plainText } from "../../support/accessibility.js";
import { HOSTILE_TEXTS, resultsOf, storedQuestion } from "../../support/fixtures.js";
import { withMarkedKit } from "../../support/hostKit.js";
import { instructorComponent, keep, place } from "../../support/web.js";

/*
 * A short answer question's results for its instructor (AC4, AC7): a row per
 * group, largest first as the results hold them, each with its text as plain
 * text, its count and percentage as text beside a bar, and "Accepted answer"
 * in words for the groups that match. "Groups to show" starts at the
 * question's own and folds the rest into "Other".
 */

const GROUPS = [
	{ text: "Paris", count: 6, correct: true },
	{ text: "Lyon", count: 3, correct: false },
	{ text: "Nice", count: 2, correct: false },
	{ text: "Lille", count: 1, correct: false },
];

async function mountResults(results: unknown, maxGroups = 10, kit = false) {
	const component = await instructorComponent("results");
	const wrapper = keep(
		mount(component, {
			props: { question: storedQuestion({ acceptedAnswers: ["Paris"], maxGroups }), results, idPrefix: "short" } as Record<string, unknown>,
			global: { plugins: [createVuetify()], ...(kit ? withMarkedKit : {}) },
			attachTo: place(),
		}),
	);
	const rows = () => wrapper.findAll("ul > li");
	const rowText = () => rows().map((row) => plainText(row.text()));
	return { wrapper, rows, rowText, text: () => plainText(wrapper.text()) };
}

describe("a short answer question's results", () => {
	it("has a row per group in the order given, each with its text, count and whole-number percentage as text", async () => {
		const { rowText } = await mountResults(resultsOf(GROUPS));

		const rows = rowText();
		expect(rows).toHaveLength(GROUPS.length + 1);
		expect(rows[0]).toContain("Paris");
		expect(rows[0]).toContain("6 (50%)");
		expect(rows[1]).toContain("Lyon");
		expect(rows[1]).toContain("3 (25%)");
		expect(rows[2]).toContain("2 (17%)");
		expect(rows[3]).toContain("1 (8%)");
	});

	it("gives each group one bar, valued at its percentage, named by its text and then its count", async () => {
		const { rows } = await mountResults(resultsOf(GROUPS));

		const [first] = rows();
		const bars = first.findAll("[role=progressbar]");
		expect(bars).toHaveLength(1);
		expect(bars[0].attributes("aria-valuenow")).toBe("50");
		expect(bars[0].attributes("aria-valuemax")).toBe("100");
		const name = nameOf(bars[0].element);
		expect(name).toContain("Paris");
		expect(name).toContain("6");
	});

	it("says \"Accepted answer\" in words, with an icon, for the groups that match and no others", async () => {
		const { rows } = await mountResults(resultsOf(GROUPS));
		const [paris, lyon] = rows();

		expect(plainText(paris.text())).toContain("Accepted answer");
		expect(paris.find(".v-icon").exists()).toBe(true);
		expect(plainText(lyon.text())).not.toContain("Accepted answer");
	});

	it("shows how many answers fell outside the groups held as Other", async () => {
		const { rowText } = await mountResults(resultsOf(GROUPS.slice(0, 2), 4));

		const other = rowText().find((row) => row.startsWith("Other"));
		expect(other).toContain("4 (31%)");
	});

	it("starts \"Groups to show\" at the question's number and folds the groups beyond it into Other", async () => {
		const { wrapper, rowText } = await mountResults(resultsOf(GROUPS, 1), 2);

		const field = wrapper.findAll<HTMLInputElement>("input").find((input) => nameOf(input.element) === "Groups to show");
		expect(field?.element.value).toBe("2");
		const rows = rowText();
		expect(rows).toHaveLength(3);
		expect(rows[0]).toContain("Paris");
		expect(rows[1]).toContain("Lyon");
		expect(rows[2]).toContain("Other");
		expect(rows[2]).toContain("4 (31%)");
	});

	it("shows more or fewer groups at once as the field changes, without a request", async () => {
		const { wrapper, rowText } = await mountResults(resultsOf(GROUPS), 2);
		const field = wrapper.findAll<HTMLInputElement>("input").find((input) => nameOf(input.element) === "Groups to show");

		await field?.setValue("3");
		expect(rowText().map((row) => row.split(" ")[0])).toEqual(["Paris", "Lyon", "Nice", "Other"]);

		await field?.setValue("1");
		expect(rowText().map((row) => row.split(" ")[0])).toEqual(["Paris", "Other"]);
		expect(rowText()[1]).toContain("6 (50%)");
	});

	it("keeps the instructor's choice of groups to show when new results arrive", async () => {
		const { wrapper, rowText } = await mountResults(resultsOf(GROUPS), 2);
		const field = wrapper.findAll<HTMLInputElement>("input").find((input) => nameOf(input.element) === "Groups to show");
		await field?.setValue("3");

		await wrapper.setProps({ results: resultsOf([{ ...GROUPS[0], count: 7 }, ...GROUPS.slice(1)]) });
		await nextTick();

		expect(rowText()).toHaveLength(4);
		expect(rowText()[0]).toContain("7");
	});

	it("says there are no answers yet, with no rows, when there are none", async () => {
		const { text, rows } = await mountResults(resultsOf([]));

		expect(text()).toContain("No answers yet.");
		expect(rows()).toHaveLength(0);
	});

	it("has nothing to say of answers being checked, as short answers have no checker", async () => {
		const { text } = await mountResults(resultsOf(GROUPS));

		expect(text()).not.toContain("Checking");
		expect(text()).not.toContain("Could not check");
	});

	it.each(HOSTILE_TEXTS)("shows the group %s literally, as text and not through the app's renderers", async (hostile) => {
		const { wrapper, text } = await mountResults(resultsOf([{ text: hostile, count: 2, correct: true }]), 10, true);

		expect(text()).toContain(hostile);
		expect(wrapper.find("img").exists()).toBe(false);
		expect(wrapper.find("[data-kit]").exists()).toBe(false);
		expect(document.body.querySelector("img")).toBeNull();
	});
});
