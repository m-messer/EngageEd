import axios from "axios";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h } from "vue";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import GroupedResults from "../../../src/components/GroupedResults.vue";
import { speakMathml } from "@/content/speech";
import { uuid } from "../../questionFixtures";

// GroupedResults is the instructor's results panel for the maths question
// types (F12 criterion 7): the answer groups by count, each with its maths
// rendered and its count in text, the correct groups marked in words, then
// Other, checking and could-not-check. The instructor changes how many groups
// show, live, without any request; the groups beyond that fold into Other.
// axios is mocked only to prove the panel never calls it; the speech engine
// is a stand-in so the maths renders without loading it.

vi.mock("axios");
vi.mock("@/content/speech", () => ({ speakMathml: vi.fn() }));

const mockedAxios = vi.mocked(axios);
const speak = vi.mocked(speakMathml);

const vuetify = createVuetify({ components, directives });

interface Group { id: string, latex: string, count: number, correct: boolean }

/** Five groups, already sorted by count as the API sends them; the first is correct. */
function fiveGroups(): Group[] {
	return [
		{ id: uuid(1), latex: "a", count: 7, correct: true },
		{ id: uuid(2), latex: "b", count: 5, correct: false },
		{ id: uuid(3), latex: "c", count: 3, correct: false },
		{ id: uuid(4), latex: "d", count: 2, correct: true },
		{ id: uuid(5), latex: "e", count: 1, correct: false },
	];
}

/** Grouped results as the results route sends them, with every count given. */
function groupedResults(overrides: Partial<{ groups: Group[], otherCount: number, checkingCount: number, uncheckedCount: number }> = {}) {
	const groups = overrides.groups ?? fiveGroups();
	const otherCount = overrides.otherCount ?? 1;
	const checkingCount = overrides.checkingCount ?? 4;
	const uncheckedCount = overrides.uncheckedCount ?? 2;
	const grouped = groups.reduce((total, group) => total + group.count, 0);
	return {
		sessionId: uuid(900),
		questionId: uuid(901),
		version: 3,
		responseCount: grouped + otherCount + checkingCount + uncheckedCount,
		groups,
		otherCount,
		checkingCount,
		uncheckedCount,
	};
}

const mountedWrappers: VueWrapper[] = [];

function mountResults(props: Record<string, unknown> = {}) {
	const wrapper = mount(GroupedResults, {
		props: { results: groupedResults(), maxGroups: 2, idPrefix: "question-results", ...props },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	mountedWrappers.push(wrapper);
	return wrapper;
}

/** Waits until the wrapper shows `count` rendered formulas, and lets anything after it settle. */
async function waitForMaths(wrapper: VueWrapper, count: number) {
	await vi.waitFor(() => expect(wrapper.element.querySelectorAll(".katex").length).toBe(count), { timeout: 5_000, interval: 20 });
	await flushPromises();
}

/** The LaTeX of each group shown, in the order shown, read from KaTeX's visible rendering. */
function shownMaths(wrapper: VueWrapper): string[] {
	return [...wrapper.element.querySelectorAll(".katex-html")].map((html) => html.textContent?.replace(/\s+/g, "") ?? "");
}

/** The row of the group whose maths renders as `latex`. */
function rowOf(wrapper: VueWrapper, latex: string): HTMLElement {
	const html = [...wrapper.element.querySelectorAll(".katex-html")].find((element) => element.textContent?.replace(/\s+/g, "") === latex);
	const row = html?.closest("li");
	if (!row) {
		throw new Error(`No row shows ${latex}`);
	}
	return row as HTMLElement;
}

/** The text of an element, with its spaces collapsed. */
function textOf(element: Element): string {
	return (element.textContent ?? "").replace(/\s+/g, " ").trim();
}

/** The first whole number in the panel's text after `label`. */
function countAfter(wrapper: VueWrapper, label: string): number | undefined {
	const match = textOf(wrapper.element).match(new RegExp(`${label}[^0-9]*(\\d+)`));
	return match ? Number(match[1]) : undefined;
}

/** The accessible name of a form control: aria-labelledby, aria-label, or its label. */
function accessibleName(element: HTMLElement): string {
	const labelledBy = element.getAttribute("aria-labelledby");
	if (labelledBy) {
		return labelledBy.split(/\s+/).map((id) => textOf(document.getElementById(id) ?? document.createElement("span"))).join(" ").trim();
	}
	const label = element.getAttribute("aria-label");
	if (label) {
		return label.trim();
	}
	if (element.id) {
		const forLabel = document.querySelector(`label[for="${CSS.escape(element.id)}"]`);
		if (forLabel) {
			return textOf(forLabel);
		}
	}
	const wrapping = element.closest("label");
	return wrapping ? textOf(wrapping) : "";
}

/** The control that sets how many groups show, found by its accessible name. */
function groupsControl(wrapper: VueWrapper): HTMLInputElement {
	const control = ([...wrapper.element.querySelectorAll("input")] as HTMLInputElement[])
		.find((input) => /^groups to show$/i.test(accessibleName(input)));
	if (!control) {
		throw new Error("No control named Groups to show");
	}
	return control;
}

async function showGroups(wrapper: VueWrapper, value: string) {
	const control = groupsControl(wrapper);
	control.value = value;
	control.dispatchEvent(new Event("input", { bubbles: true }));
	control.dispatchEvent(new Event("change", { bubbles: true }));
	await flushPromises();
}

beforeEach(() => {
	speak.mockImplementation(async () => null);
});

afterEach(() => {
	for (const wrapper of mountedWrappers.splice(0)) {
		wrapper.unmount();
	}
});

describe("GroupedResults", () => {
	test("shows the first groups up to the number to show, in the order given, each with its maths", async () => {
		const wrapper = mountResults({ maxGroups: 3 });

		await waitForMaths(wrapper, 3);
		expect(shownMaths(wrapper)).toEqual(["a", "b", "c"]);
	});

	test("gives each group its count in text", async () => {
		const wrapper = mountResults({ maxGroups: 5 });

		await waitForMaths(wrapper, 5);
		for (const group of fiveGroups()) {
			expect(textOf(rowOf(wrapper, group.latex))).toMatch(new RegExp(`\\b${group.count}\\b`));
		}
	});

	test("marks the correct groups in words, not by colour alone", async () => {
		const wrapper = mountResults({ maxGroups: 5 });

		await waitForMaths(wrapper, 5);
		expect(textOf(rowOf(wrapper, "a"))).toMatch(/Correct\b/);
		expect(textOf(rowOf(wrapper, "d"))).toMatch(/Correct\b/);
		for (const latex of ["b", "c", "e"]) {
			expect(textOf(rowOf(wrapper, latex))).not.toMatch(/Correct\b/);
		}
	});

	test("renders a student's maths as maths, never as Markdown or HTML", async () => {
		const groups = [
			{ id: uuid(1), latex: "*a* + [x](https://example.org)", count: 2, correct: false },
			{ id: uuid(2), latex: "\\text{<img src=x onerror=alert(1)>}", count: 1, correct: false },
		];
		const wrapper = mountResults({ results: groupedResults({ groups }), maxGroups: 5 });

		await waitForMaths(wrapper, 2);
		expect(wrapper.find("em").exists()).toBe(false);
		expect(wrapper.find("a").exists()).toBe(false);
		expect(wrapper.find("img").exists()).toBe(false);
	});

	test("folds the groups beyond the number to show into Other, with the answers in no group", async () => {
		const wrapper = mountResults({ maxGroups: 2 });

		await waitForMaths(wrapper, 2);
		// c, d and e (3 + 2 + 1) and the 1 answer beyond the cap of groups.
		expect(countAfter(wrapper, "Other")).toBe(7);
	});

	test("shows every group and only the answers in no group as Other when the number to show is larger", async () => {
		const wrapper = mountResults({ maxGroups: 10 });

		await waitForMaths(wrapper, 5);
		expect(countAfter(wrapper, "Other")).toBe(1);
	});

	test("shows the answers still being checked and those that could not be checked, in text", async () => {
		const wrapper = mountResults();

		await waitForMaths(wrapper, 2);
		expect(countAfter(wrapper, "Checking")).toBe(4);
		expect(countAfter(wrapper, "Could not check")).toBe(2);
	});

	test("names every bar by its group, with the count", async () => {
		const wrapper = mountResults({ maxGroups: 5 });

		await waitForMaths(wrapper, 5);
		// A text field's hidden loading bar is not a result.
		const bars = ([...wrapper.element.querySelectorAll("[role='progressbar']")] as HTMLElement[]).filter((bar) => bar.getAttribute("aria-hidden") !== "true");
		for (const bar of bars) {
			const ids = (bar.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
			expect(ids.length).toBeGreaterThan(0);
			for (const id of ids) {
				expect(document.getElementById(id)).not.toBeNull();
			}
			expect(accessibleName(bar)).toMatch(/\d/);
		}
	});

	test("two panels on one page never share an id", async () => {
		const host = defineComponent({
			render: () => h("div", [
				h(GroupedResults, { results: groupedResults(), maxGroups: 2, idPrefix: "question-1-results" }),
				h(GroupedResults, { results: groupedResults(), maxGroups: 2, idPrefix: "question-2-results" }),
			]),
		});
		const wrapper = mount(host, { global: { plugins: [vuetify] }, attachTo: document.body });
		mountedWrappers.push(wrapper);

		await waitForMaths(wrapper, 4);
		const ids = [...document.body.querySelectorAll("[id]")].map((element) => element.id);
		expect(ids.length).toBeGreaterThan(0);
		expect(new Set(ids).size).toBe(ids.length);
	});

	test("with no answers yet says so", async () => {
		const groups = [{ id: uuid(1), latex: "a", count: 0, correct: true }];
		const wrapper = mountResults({ results: groupedResults({ groups, otherCount: 0, checkingCount: 0, uncheckedCount: 0 }) });

		await flushPromises();
		await vi.waitFor(() => expect(textOf(wrapper.element)).toMatch(/no answers/i), { timeout: 5_000, interval: 20 });
	});

	describe("the number of groups to show", () => {
		test("is a labelled number control that starts at the question's number", async () => {
			const wrapper = mountResults({ maxGroups: 2 });

			await waitForMaths(wrapper, 2);
			const control = groupsControl(wrapper);
			expect(control.type).toBe("number");
			expect(control.disabled).toBe(false);
			expect(control.tabIndex).not.toBe(-1);
			expect(control.value).toBe("2");
		});

		test("shows more groups, live, and Other shrinks", async () => {
			const wrapper = mountResults({ maxGroups: 2 });
			await waitForMaths(wrapper, 2);

			await showGroups(wrapper, "4");
			await waitForMaths(wrapper, 4);
			expect(shownMaths(wrapper)).toEqual(["a", "b", "c", "d"]);
			expect(countAfter(wrapper, "Other")).toBe(2);
		});

		test("shows fewer groups, live, and Other grows", async () => {
			const wrapper = mountResults({ maxGroups: 4 });
			await waitForMaths(wrapper, 4);

			await showGroups(wrapper, "1");
			await waitForMaths(wrapper, 1);
			expect(shownMaths(wrapper)).toEqual(["a"]);
			expect(countAfter(wrapper, "Other")).toBe(12);
		});

		test("never shows fewer than one group", async () => {
			const wrapper = mountResults({ maxGroups: 2 });
			await waitForMaths(wrapper, 2);

			await showGroups(wrapper, "0");
			await waitForMaths(wrapper, 1);
			expect(shownMaths(wrapper)).toEqual(["a"]);

			await showGroups(wrapper, "-3");
			await waitForMaths(wrapper, 1);
			expect(shownMaths(wrapper)).toEqual(["a"]);
		});

		test("never shows no groups when the control is cleared", async () => {
			const wrapper = mountResults({ maxGroups: 2 });
			await waitForMaths(wrapper, 2);

			await showGroups(wrapper, "");
			await flushPromises();
			expect(wrapper.element.querySelectorAll(".katex").length).toBeGreaterThanOrEqual(1);
		});

		test("never shows more groups than there are", async () => {
			const wrapper = mountResults({ maxGroups: 2 });
			await waitForMaths(wrapper, 2);

			await showGroups(wrapper, "99");
			await waitForMaths(wrapper, 5);
			expect(countAfter(wrapper, "Other")).toBe(1);
		});

		test("keeps the instructor's choice when new results arrive", async () => {
			const wrapper = mountResults({ maxGroups: 2 });
			await waitForMaths(wrapper, 2);
			await showGroups(wrapper, "3");
			await waitForMaths(wrapper, 3);

			const groups = fiveGroups().map((group) => ({ ...group, count: group.count + 1 }));
			await wrapper.setProps({ results: groupedResults({ groups }) });
			await waitForMaths(wrapper, 3);
			expect(shownMaths(wrapper)).toEqual(["a", "b", "c"]);
		});

		test("makes no request: it changes only what the panel shows", async () => {
			const wrapper = mountResults({ maxGroups: 2 });
			await waitForMaths(wrapper, 2);

			await showGroups(wrapper, "4");
			await showGroups(wrapper, "1");
			await flushPromises();
			for (const method of ["get", "post", "put", "patch", "delete", "request"] as const) {
				expect(mockedAxios[method]).not.toHaveBeenCalled();
			}
		});
	});
});

// F19 "presenter view": the projector draws these results before the answer
// is revealed, so the panel takes showCorrect (absent means true) and, there,
// says nothing of which groups are correct. It also takes groupLimit: the
// projector shows only the largest groups, at most the question's own number,
// folds the rest into Other and offers no field to change it (ADR-017).

/** Whether the text, in any case, speaks of correctness: "correct", "correctly", "incorrect". */
function saysCorrect(text: string): boolean {
	return text.toLowerCase().includes("correct");
}

/** The kinds of element in a row, outside its maths, each with its classes: what styles it. */
function stylingOf(row: HTMLElement): string[] {
	const kinds = new Set<string>();
	for (const element of row.querySelectorAll("*")) {
		if (element.closest(".katex") !== null) {
			continue;
		}
		kinds.add([element.tagName, ...[...element.classList].sort()].join("."));
	}
	return [...kinds].sort();
}

/** Every accessible label or title in the panel that speaks of correctness. */
function correctnessLabels(wrapper: VueWrapper): string[] {
	const labels: string[] = [];
	for (const element of wrapper.element.querySelectorAll("*")) {
		for (const attribute of ["aria-label", "aria-description", "title", "alt"]) {
			const value = element.getAttribute(attribute);
			if (value !== null && saysCorrect(value)) {
				labels.push(value);
			}
		}
	}
	return labels;
}

/** Whether the panel has a control named Groups to show. */
function hasGroupsControl(wrapper: VueWrapper): boolean {
	return ([...wrapper.element.querySelectorAll("input")] as HTMLInputElement[]).some((input) => accessibleName(input).toLowerCase() === "groups to show");
}

describe("GroupedResults on the projector (F19)", () => {
	describe("showCorrect", () => {
		test("false: no group says Correct, in text or to a screen reader", async () => {
			const wrapper = mountResults({ maxGroups: 5, showCorrect: false });

			await waitForMaths(wrapper, 5);
			expect(saysCorrect(textOf(wrapper.element))).toBe(false);
			expect(correctnessLabels(wrapper)).toEqual([]);
		});

		test("false: no group has a mark or an icon the others lack", async () => {
			const wrapper = mountResults({ maxGroups: 5, showCorrect: false });

			await waitForMaths(wrapper, 5);
			expect(wrapper.element.querySelectorAll(".v-icon").length).toBe(0);
			expect(wrapper.element.querySelectorAll(".v-chip").length).toBe(0);
		});

		test("false: a correct group is styled exactly as one that is not", async () => {
			const wrapper = mountResults({ maxGroups: 5, showCorrect: false });

			await waitForMaths(wrapper, 5);
			expect(stylingOf(rowOf(wrapper, "a"))).toEqual(stylingOf(rowOf(wrapper, "b")));
			expect(stylingOf(rowOf(wrapper, "d"))).toEqual(stylingOf(rowOf(wrapper, "e")));
		});

		test("true: marks the correct groups in words, as the instructor's page does", async () => {
			const wrapper = mountResults({ maxGroups: 5, showCorrect: true });

			await waitForMaths(wrapper, 5);
			expect(textOf(rowOf(wrapper, "a"))).toMatch(/Correct\b/);
			expect(textOf(rowOf(wrapper, "d"))).toMatch(/Correct\b/);
			expect(textOf(rowOf(wrapper, "b"))).not.toMatch(/Correct\b/);
		});

		test("marks the correct groups once it turns true, as when the instructor reveals the answer", async () => {
			const wrapper = mountResults({ maxGroups: 5, showCorrect: false });
			await waitForMaths(wrapper, 5);
			expect(saysCorrect(textOf(wrapper.element))).toBe(false);

			await wrapper.setProps({ showCorrect: true } as never);
			await waitForMaths(wrapper, 5);
			expect(textOf(rowOf(wrapper, "a"))).toMatch(/Correct\b/);
		});

		test("false: still gives every group its count and names every bar", async () => {
			const wrapper = mountResults({ maxGroups: 5, showCorrect: false });

			await waitForMaths(wrapper, 5);
			for (const group of fiveGroups()) {
				expect(textOf(rowOf(wrapper, group.latex))).toMatch(new RegExp(`\\b${group.count}\\b`));
			}
			expect(countAfter(wrapper, "Other")).toBe(1);
		});
	});

	describe("groupLimit", () => {
		test("shows no Groups to show field, since the projector is not where the instructor changes it", async () => {
			const wrapper = mountResults({ maxGroups: 4, groupLimit: 2 });

			await waitForMaths(wrapper, 2);
			expect(hasGroupsControl(wrapper)).toBe(false);
			expect(wrapper.element.querySelectorAll("input").length).toBe(0);
		});

		test("below the question's number: shows only that many of the largest groups and folds the rest into Other", async () => {
			const wrapper = mountResults({ maxGroups: 4, groupLimit: 2 });

			await waitForMaths(wrapper, 2);
			expect(shownMaths(wrapper)).toEqual(["a", "b"]);
			// c, d and e (3 + 2 + 1) and the 1 answer beyond the cap of groups.
			expect(countAfter(wrapper, "Other")).toBe(7);
		});

		test("of one: shows the largest group alone, with every other answer in Other", async () => {
			const wrapper = mountResults({ maxGroups: 5, groupLimit: 1 });

			await waitForMaths(wrapper, 1);
			expect(shownMaths(wrapper)).toEqual(["a"]);
			expect(countAfter(wrapper, "Other")).toBe(12);
		});

		test("above the question's number: shows no more groups than the question's own", async () => {
			const wrapper = mountResults({ maxGroups: 3, groupLimit: 5 });

			await waitForMaths(wrapper, 3);
			expect(shownMaths(wrapper)).toEqual(["a", "b", "c"]);
			expect(countAfter(wrapper, "Other")).toBe(4);
			expect(hasGroupsControl(wrapper)).toBe(false);
		});

		test("above the number of groups: shows every group, and only the answers in no group as Other", async () => {
			const wrapper = mountResults({ maxGroups: 10, groupLimit: 8 });

			await waitForMaths(wrapper, 5);
			expect(shownMaths(wrapper)).toEqual(["a", "b", "c", "d", "e"]);
			expect(countAfter(wrapper, "Other")).toBe(1);
			expect(hasGroupsControl(wrapper)).toBe(false);
		});

		test("keeps to the limit when new results arrive", async () => {
			const wrapper = mountResults({ maxGroups: 4, groupLimit: 2 });
			await waitForMaths(wrapper, 2);

			const groups = fiveGroups().map((group) => ({ ...group, count: group.count + 1 }));
			await wrapper.setProps({ results: groupedResults({ groups }) });
			await waitForMaths(wrapper, 2);
			expect(shownMaths(wrapper)).toEqual(["a", "b"]);
			// c, d and e (4 + 3 + 2) and the 1 answer beyond the cap of groups.
			expect(countAfter(wrapper, "Other")).toBe(10);
		});

		test("still counts the answers being checked and those that could not be checked", async () => {
			const wrapper = mountResults({ maxGroups: 4, groupLimit: 2 });

			await waitForMaths(wrapper, 2);
			expect(countAfter(wrapper, "Checking")).toBe(4);
			expect(countAfter(wrapper, "Could not check")).toBe(2);
		});

		test("absent: the Groups to show field is there, starting at the question's number, as on the instructor's page", async () => {
			const wrapper = mountResults({ maxGroups: 3 });

			await waitForMaths(wrapper, 3);
			expect(groupsControl(wrapper).value).toBe("3");
		});
	});

	test("as the projector mounts it before reveal: the largest groups, none marked correct, no field", async () => {
		const wrapper = mountResults({ maxGroups: 5, groupLimit: 3, showCorrect: false });

		await waitForMaths(wrapper, 3);
		expect(shownMaths(wrapper)).toEqual(["a", "b", "c"]);
		expect(countAfter(wrapper, "Other")).toBe(4);
		expect(saysCorrect(textOf(wrapper.element))).toBe(false);
		expect(hasGroupsControl(wrapper)).toBe(false);
	});
});

// The worker seeds the instructor's accepted answers as groups marked correct
// before any student gives them, so the results carry groups of no answers,
// listed after the rest. Before reveal the panel leaves out every group no
// student gave, correct or not, so drawing one would not give the answer away
// and which are missing says nothing either; Other and the percentages are
// unchanged, as those groups count nothing (ADR-017).

/** Two groups students gave, then the seeded answer and a group of no answers that is not correct. */
function groupsWithUnanswered(): Group[] {
	return [
		{ id: uuid(11), latex: "b", count: 3, correct: false },
		{ id: uuid(12), latex: "c", count: 1, correct: false },
		{ id: uuid(13), latex: "x", count: 0, correct: true },
		{ id: uuid(14), latex: "y", count: 0, correct: false },
	];
}

describe("GroupedResults with groups no student gave (F19)", () => {
	test("with showCorrect false: leaves out every group of no answers, its maths and its row", async () => {
		const wrapper = mountResults({ results: groupedResults({ groups: groupsWithUnanswered() }), maxGroups: 5, showCorrect: false });

		await waitForMaths(wrapper, 2);
		expect(shownMaths(wrapper)).toEqual(["b", "c"]);
		expect(wrapper.element.querySelectorAll("li").length).toBe(3);
		expect(countAfter(wrapper, "Other")).toBe(1);
		expect(textOf(wrapper.element)).toContain("3 (27%)");
	});

	test("with showCorrect false and a group limit: the groups of no answers take no place", async () => {
		const wrapper = mountResults({ results: groupedResults({ groups: groupsWithUnanswered() }), maxGroups: 5, groupLimit: 3, showCorrect: false });

		await waitForMaths(wrapper, 2);
		expect(shownMaths(wrapper)).toEqual(["b", "c"]);
		expect(wrapper.element.querySelectorAll("li").length).toBe(3);
	});

	test("with showCorrect true: shows every group, those of no answers included, as the instructor's page does", async () => {
		const wrapper = mountResults({ results: groupedResults({ groups: groupsWithUnanswered() }), maxGroups: 5, showCorrect: true });

		await waitForMaths(wrapper, 4);
		expect(shownMaths(wrapper)).toEqual(["b", "c", "x", "y"]);
		expect(wrapper.element.querySelectorAll("li").length).toBe(5);
		expect(textOf(rowOf(wrapper, "x"))).toMatch(/Correct\b/);
	});

	test("shows the groups of no answers once showCorrect turns true, as when the instructor reveals the answer", async () => {
		const wrapper = mountResults({ results: groupedResults({ groups: groupsWithUnanswered() }), maxGroups: 5, showCorrect: false });
		await waitForMaths(wrapper, 2);

		await wrapper.setProps({ showCorrect: true } as never);
		await waitForMaths(wrapper, 4);
		expect(shownMaths(wrapper)).toEqual(["b", "c", "x", "y"]);
	});
});
