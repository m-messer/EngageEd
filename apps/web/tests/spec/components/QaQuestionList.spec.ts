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

function asked(n: number, text: string): QaQuestion {
	return { id: uuid(n), text, askedAt: new Date(STARTED + n * 1000).toISOString(), questionId: null };
}

let wrapper: VueWrapper | undefined;

function mountList(questions: QaQuestion[], announce = false) {
	wrapper = mount(QaQuestionList, {
		props: { questions, announce, idPrefix: "test-qa" },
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
});
