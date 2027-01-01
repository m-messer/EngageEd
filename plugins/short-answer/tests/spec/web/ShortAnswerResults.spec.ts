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

/*
 * F19 "presenter view": the projector draws these results before the answer
 * is revealed, so they take showCorrect (absent means true) and, when it is
 * false, say nothing of which group is accepted. They also take groupLimit:
 * the projector shows at most that many of the largest groups, and never more
 * than the question's own number, folds the rest into Other and offers no
 * "Groups to show" field (ADR-017).
 */

async function mountOnProjector(results: unknown, maxGroups: number, extra: Record<string, unknown>) {
	const component = await instructorComponent("results");
	const wrapper = keep(
		mount(component, {
			props: { question: storedQuestion({ acceptedAnswers: ["Paris"], maxGroups }), results, idPrefix: "short", ...extra } as Record<string, unknown>,
			global: { plugins: [createVuetify()] },
			attachTo: place(),
		}),
	);
	const rowText = () => wrapper.findAll("ul > li").map((row) => plainText(row.text()));
	const field = () => wrapper.findAll<HTMLInputElement>("input").find((input) => nameOf(input.element) === "Groups to show");
	return { wrapper, rowText, field, text: () => plainText(wrapper.text()) };
}

/** Whether the text, in any case, speaks of an accepted or correct answer. */
function saysAccepted(text: string): boolean {
	const lower = text.toLowerCase();
	return lower.includes("accepted") || lower.includes("correct");
}

/** The kinds of element in a row, each with its classes: what styles it. */
function stylingOf(row: Element): string[] {
	const kinds = new Set<string>();
	for (const element of row.querySelectorAll("*")) {
		kinds.add([element.tagName, ...[...element.classList].sort()].join("."));
	}
	return [...kinds].sort();
}

/** Every accessible label or title that speaks of an accepted or correct answer. */
function acceptanceLabels(root: Element): string[] {
	const labels: string[] = [];
	for (const element of root.querySelectorAll("*")) {
		for (const attribute of ["aria-label", "aria-description", "title", "alt"]) {
			const value = element.getAttribute(attribute);
			if (value !== null && saysAccepted(value)) {
				labels.push(value);
			}
		}
	}
	return labels;
}

describe("a short answer question's results on the projector (F19)", () => {
	describe("showCorrect", () => {
		it("false: no group says it is accepted, in text or to a screen reader", async () => {
			const { wrapper } = await mountOnProjector(resultsOf(GROUPS), 10, { showCorrect: false });

			expect(saysAccepted(wrapper.element.textContent ?? "")).toBe(false);
			expect(acceptanceLabels(wrapper.element)).toEqual([]);
		});

		it("false: no group has an icon or a chip the others lack, and the accepted one is styled as the rest", async () => {
			const { wrapper } = await mountOnProjector(resultsOf(GROUPS), 10, { showCorrect: false });

			expect(wrapper.findAll(".v-icon")).toHaveLength(0);
			expect(wrapper.findAll(".v-chip")).toHaveLength(0);
			const [paris, lyon] = wrapper.findAll("ul > li");
			expect(stylingOf(paris.element)).toEqual(stylingOf(lyon.element));
		});

		it("false: still gives every group its text, count and percentage", async () => {
			const { rowText } = await mountOnProjector(resultsOf(GROUPS), 10, { showCorrect: false });

			const rows = rowText();
			expect(rows[0]).toContain("Paris");
			expect(rows[0]).toContain("6 (50%)");
			expect(rows[1]).toContain("3 (25%)");
		});

		it("true: says \"Accepted answer\" for the groups that match, as on the instructor's page", async () => {
			const { rowText } = await mountOnProjector(resultsOf(GROUPS), 10, { showCorrect: true });

			expect(rowText()[0]).toContain("Accepted answer");
			expect(rowText()[1]).not.toContain("Accepted answer");
		});

		it("says \"Accepted answer\" once it turns true, as when the instructor reveals the answer", async () => {
			const { wrapper, rowText } = await mountOnProjector(resultsOf(GROUPS), 10, { showCorrect: false });
			expect(saysAccepted(wrapper.element.textContent ?? "")).toBe(false);

			await wrapper.setProps({ showCorrect: true });
			expect(rowText()[0]).toContain("Accepted answer");
		});
	});

	describe("groupLimit", () => {
		it("shows no \"Groups to show\" field", async () => {
			const { wrapper, field } = await mountOnProjector(resultsOf(GROUPS), 3, { groupLimit: 2 });

			expect(field()).toBeUndefined();
			expect(wrapper.findAll("input")).toHaveLength(0);
		});

		it("below the question's number: shows that many of the largest groups and folds the rest into Other", async () => {
			const { rowText } = await mountOnProjector(resultsOf(GROUPS, 1), 3, { groupLimit: 2 });

			const rows = rowText();
			expect(rows.map((row) => row.split(" ")[0])).toEqual(["Paris", "Lyon", "Other"]);
			// Nice and Lille (2 + 1) and the 1 answer in no group, of 13.
			expect(rows[2]).toContain("4 (31%)");
		});

		it("above the question's number: shows no more groups than the question's own", async () => {
			const { rowText, field } = await mountOnProjector(resultsOf(GROUPS), 2, { groupLimit: 4 });

			expect(rowText().map((row) => row.split(" ")[0])).toEqual(["Paris", "Lyon", "Other"]);
			expect(rowText()[2]).toContain("3 (25%)");
			expect(field()).toBeUndefined();
		});

		it("above the number of groups: shows every group, and only the answers in no group as Other", async () => {
			const { rowText, field } = await mountOnProjector(resultsOf(GROUPS, 1), 10, { groupLimit: 8 });

			expect(rowText().map((row) => row.split(" ")[0])).toEqual(["Paris", "Lyon", "Nice", "Lille", "Other"]);
			expect(rowText()[4]).toContain("1 (8%)");
			expect(field()).toBeUndefined();
		});

		it("keeps to the limit when new results arrive", async () => {
			const { wrapper, rowText } = await mountOnProjector(resultsOf(GROUPS), 3, { groupLimit: 1 });

			await wrapper.setProps({ results: resultsOf([{ ...GROUPS[0], count: 7 }, ...GROUPS.slice(1)]) });
			await nextTick();

			expect(rowText().map((row) => row.split(" ")[0])).toEqual(["Paris", "Other"]);
			expect(rowText()[1]).toContain("6 (46%)");
		});

		it("absent: the \"Groups to show\" field is there, starting at the question's number", async () => {
			const { field } = await mountOnProjector(resultsOf(GROUPS), 3, {});

			expect(field()?.element.value).toBe("3");
		});
	});

	it("as the projector mounts it before reveal: the largest groups, none accepted, no field", async () => {
		const { wrapper, rowText, field } = await mountOnProjector(resultsOf(GROUPS), 10, { groupLimit: 2, showCorrect: false });

		expect(rowText().map((row) => row.split(" ")[0])).toEqual(["Paris", "Lyon", "Other"]);
		expect(saysAccepted(wrapper.element.textContent ?? "")).toBe(false);
		expect(field()).toBeUndefined();
	});
});
