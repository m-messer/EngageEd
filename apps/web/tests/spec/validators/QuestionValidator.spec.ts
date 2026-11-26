import { QUESTION_EXPLANATION_MAX_LENGTH } from "@engageed/shared";
import { describe, expect, test } from "vitest";
import { questionExplanationRule } from "../../../src/validators/QuestionValidator";

describe("questionExplanationRule", () => {
	test("accepts an empty, blank or filled explanation up to the limit", () => {
		expect(questionExplanationRule("")).toBe(true);
		expect(questionExplanationRule("  \n ")).toBe(true);
		expect(questionExplanationRule(undefined)).toBe(true);
		expect(questionExplanationRule("Two is the only **even** prime.")).toBe(true);
		expect(questionExplanationRule("e".repeat(QUESTION_EXPLANATION_MAX_LENGTH))).toBe(true);
	});

	test("refuses one over the limit with the shared message", () => {
		expect(questionExplanationRule("e".repeat(QUESTION_EXPLANATION_MAX_LENGTH + 1)))
			.toBe(`The explanation must be at most ${QUESTION_EXPLANATION_MAX_LENGTH} characters long.`);
	});
});
