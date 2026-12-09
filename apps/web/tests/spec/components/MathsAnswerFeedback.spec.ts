import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import MathsAnswerFeedback from "../../../src/components/MathsAnswerFeedback.vue";
import { mathsOf, renderedMaths } from "../../renderedMaths";

// MathsAnswerFeedback is what a student sees of the right answer to a
// question type whose answer is maths, once it is revealed: the accepted
// answers as maths in a list named by its heading, and a note in words when
// their answer could not be checked. It never names a question type itself.

vi.mock("@/content/speech", () => ({ speakMathml: vi.fn(async () => null) }));

const vuetify = createVuetify({ components, directives });

let wrapper: { unmount(): void } | undefined;

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	document.body.innerHTML = "";
});

function mountFeedback(acceptedAnswers: string[], checkFailed = false) {
	wrapper = mount(MathsAnswerFeedback, {
		props: { acceptedAnswers, checkFailed, idPrefix: "f" },
		global: { plugins: [vuetify] },
		attachTo: document.body,
	});
}

/** The accessible name a list gets from the element it is labelled by. */
function listName(): string {
	const id = document.querySelector("ul")?.getAttribute("aria-labelledby") ?? "";
	return document.getElementById(id)?.textContent?.trim() ?? "";
}

/** The paragraph saying the answer could not be checked, if there is one. */
function checkFailedNote(): HTMLParagraphElement | undefined {
	return [...document.querySelectorAll("p")].find((paragraph) => /couldn't check your answer/i.test(paragraph.textContent ?? ""));
}

describe("MathsAnswerFeedback", () => {
	test("one accepted answer is headed in the singular, as maths in the list it names", async () => {
		mountFeedback(["2x"]);

		expect(listName()).toBe("Accepted answer");
		await vi.waitFor(() => expect(renderedMaths()).toEqual(mathsOf("2x")), { timeout: 5000, interval: 20 });
		expect(checkFailedNote()).toBeUndefined();
	});

	test("several are headed in the plural, in order", async () => {
		mountFeedback(["2x", "x+x"]);

		expect(listName()).toBe("Accepted answers");
		await vi.waitFor(() => expect(renderedMaths()).toEqual(mathsOf("2x", "x+x")), { timeout: 5000, interval: 20 });
	});

	test("a failed check says so in words, beside an icon hidden from screen readers", () => {
		mountFeedback(["2x", "x+x"], true);

		const note = checkFailedNote();
		expect(note).toBeDefined();
		expect(note!.querySelector(".v-icon")?.getAttribute("aria-hidden")).toBe("true");
		expect(note!.textContent).toContain("Use the accepted answers below to check it yourself.");
	});

	test("a failed check with one accepted answer points to it in the singular", () => {
		mountFeedback(["2x"], true);

		expect(checkFailedNote()!.textContent).toContain("Use the accepted answer below to check it yourself.");
	});
});
