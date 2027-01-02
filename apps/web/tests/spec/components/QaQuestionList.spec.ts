import type { QaQuestion } from "@engageed/shared";
import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import QaQuestionList from "../../../src/components/QaQuestionList.vue";
import { uuid, vuetify } from "../../questions";

// Component tests for the instructor's grouped list of audience questions
// (F18), which the live session page, a Q&A slot's results and the review
// share: the groups in order, the count, the empty state and plain text.

global.ResizeObserver = require("resize-observer-polyfill");

const STARTED = Date.parse("2026-11-19T10:00:00.000Z");

function asked(n: number, text: string, questionId: string | null = null): QaQuestion {
	return { id: uuid(n), text, askedAt: new Date(STARTED + n * 1000).toISOString(), questionId };
}

const SLOT_ONE = uuid(501);
const SLOT_TWO = uuid(502);

let wrapper: VueWrapper | undefined;

function mountList(questions: QaQuestion[], announce = false, prompts?: Map<string, string>) {
	wrapper = mount(QaQuestionList, {
		props: { questions, announce, idPrefix: "test-qa", ...(prompts ? { prompts } : {}) },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
	return wrapper;
}

const items = () => [...document.querySelectorAll("li")].map((item) => item.textContent?.trim().split("\n").map((line) => line.trim()).filter((line) => line !== "").join(" ") ?? "");
const statuses = () => [...document.querySelectorAll("[role=status]")];

beforeEach(() => {
	document.body.innerHTML = "";
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("QaQuestionList", () => {
	test("shows one item per group, most asked first, saying how many asked when more than one", () => {
		mountList([asked(1, "Is it on the exam?"), asked(2, "Why?"), asked(3, "why"), asked(4, "WHY")]);

		expect(items()).toHaveLength(2);
		expect(items()[0]).toContain("Why?");
		expect(items()[0]).toContain("Asked by 3 students");
		expect(items()[1]).toContain("Is it on the exam?");
		expect(items()[1]).not.toContain("Asked by");
	});

	test("gives the total, which is a polite status only when it is to be announced", async () => {
		mountList([asked(1, "Why?"), asked(2, "why")], true);

		expect(statuses()).toHaveLength(1);
		expect(statuses()[0].textContent?.trim()).toBe("2 questions");
		expect(statuses()[0].getAttribute("aria-live")).not.toBe("assertive");

		await wrapper!.setProps({ questions: [asked(1, "Why?")], announce: false });

		expect(statuses()).toHaveLength(0);
		expect(document.body.textContent).toContain("1 question");
	});

	test("says there are no questions yet when there are none, with no list item", () => {
		mountList([]);

		expect(items()).toHaveLength(0);
		expect(document.body.textContent).toContain("No questions yet.");
	});

	test("shows markup and maths as plain text", () => {
		mountList([asked(1, "<img src=x onerror=alert(1)>"), asked(2, "$x$")]);

		expect(document.querySelector("img")).toBeNull();
		expect(document.querySelector(".katex, math")).toBeNull();
		expect(document.body.textContent).toContain("<img src=x onerror=alert(1)>");
		expect(document.body.textContent).toContain("$x$");
	});

	// F18b: a new optional prop, `prompts` (a ReadonlyMap of question id to
	// prompt), names where a group was asked, as QaSlotGroups took it.
	describe("where a group was asked (F18b)", () => {
		const prompts = new Map([[SLOT_ONE, "What would you like to ask about week three?"], [SLOT_TWO, "Anything unclear from the lecture?"]]);

		test("a group asked in a slot says Asked during and its prompt; one asked outside any slot says nothing of the kind", () => {
			mountList([asked(1, "Why?", SLOT_ONE), asked(2, "Is it on the exam?")], false, prompts);

			expect(items()[0]).toContain("Why?");
			expect(items()[0]).toContain("Asked during: What would you like to ask about week three?");
			expect(items()[1]).toContain("Is it on the exam?");
			expect(items()[1]).not.toContain("Asked during");
		});

		test("without prompts nothing says Asked during, as on the review page's lists", () => {
			mountList([asked(1, "Why?", SLOT_ONE)]);

			expect(items()[0]).not.toContain("Asked during");
		});

		test("the same text asked in two slots, and outside any, is one group naming both slots", () => {
			mountList([asked(1, "Why?", SLOT_ONE), asked(2, "why", SLOT_TWO), asked(3, "WHY?")], false, prompts);

			expect(items()).toHaveLength(1);
			expect(items()[0]).toContain("Asked by 3 students");
			expect(items()[0]).toContain("What would you like to ask about week three?");
			expect(items()[0]).toContain("Anything unclear from the lecture?");
		});

		test("a slot named twice in one group is named once", () => {
			mountList([asked(1, "Why?", SLOT_ONE), asked(2, "why", SLOT_ONE)], false, prompts);

			const item = items()[0];
			expect(item.split("What would you like to ask about week three?")).toHaveLength(2);
		});

		test("a slot the prompts do not know, as one deleted from the collection, is named as a Q&A slot", () => {
			mountList([asked(1, "Why?", uuid(599)), asked(2, "Is it on the exam?")], false, prompts);

			expect(items()[0]).toContain("Asked during: a Q&A slot");
			expect(items()[1]).not.toContain("Asked during");
		});

		test("a prompt of markup or maths shows as plain text", () => {
			mountList([asked(1, "Why?", SLOT_ONE), asked(2, "How?", SLOT_TWO)], false, new Map([[SLOT_ONE, "<img src=x onerror=alert(1)>"], [SLOT_TWO, "$x$"]]));

			expect(document.querySelector("img")).toBeNull();
			expect(document.querySelector(".katex, math")).toBeNull();
			expect(document.body.textContent).toContain("Asked during: <img src=x onerror=alert(1)>");
			expect(document.body.textContent).toContain("Asked during: $x$");
		});
	});
});
