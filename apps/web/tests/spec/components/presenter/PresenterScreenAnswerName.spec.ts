import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mcqStudentView, presenterScreen, screenQuestion, stamp, storedMcq } from "../../../presenterFixtures";
import { mountPresenterScreen, unmountPresenterScreen } from "../../../presenterScreenMount";
import { uuid } from "../../../questionFixtures";
import { accessibleName, stubVisualViewport } from "../../../questions";

/*
 * F19 review finding: the disabled answer a projector shows is named by the
 * question's prompt, as the student's own is, since every answer component
 * names itself by the element `<idPrefix>-prompt` the shell gives it.
 */

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const SHORT_ANSWER_TYPE = "io.github.m-messer.engageed.short-answer";

beforeEach(() => {
	document.body.innerHTML = "";
});

afterEach(() => {
	unmountPresenterScreen();
});

describe("the disabled answer's accessible name", () => {
	test("a multiple-choice question's radio group is named by its prompt", async () => {
		const stored = storedMcq(1, "What is 2 + 2?");
		await mountPresenterScreen({ screen: presenterScreen({ updatedAt: stamp(1), question: screenQuestion({ id: stored.id, view: mcqStudentView(stored) }) }) });

		const group = document.querySelector("[role=\"radiogroup\"]");
		expect(group, "a radio group").not.toBeNull();
		expect(accessibleName(group!)).toContain("What is 2 + 2?");
	});

	test("a short answer question's text field is named by its prompt", async () => {
		const id = uuid(77);
		const view = { kind: "student" as const, question: { id, prompt: "Name a prime number.", type: SHORT_ANSWER_TYPE, content: { maxLength: 80 } } };
		await mountPresenterScreen({ screen: presenterScreen({ updatedAt: stamp(1), question: screenQuestion({ id, view }) }) });

		const input = document.querySelector("input[type=\"text\"], input:not([type])");
		expect(input, "a text field").not.toBeNull();
		expect(accessibleName(input!)).toContain("Name a prime number.");
	});
});
