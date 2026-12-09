import { describe, expect, it } from "vitest";
import { MAX_ANSWER_GROUPS } from "../../../src/questions/evaluation.js";
import {
	DEFAULT_MAX_GROUPS,
	MATHS_LATEX_MAX_LENGTH,
	mathsLatexSchema,
	maxGroupsSchema,
} from "../../../src/questions/grouped.js";

describe("mathsLatexSchema", () => {
	it("keeps LaTeX trimmed", () => {
		expect(mathsLatexSchema.parse("  \\frac{1}{2}x ")).toBe("\\frac{1}{2}x");
	});

	it("refuses empty or invisible LaTeX", () => {
		expect(mathsLatexSchema.safeParse("").error?.issues[0]?.message).toBe("You must enter an answer.");
		expect(mathsLatexSchema.safeParse("   ").success).toBe(false);
		expect(mathsLatexSchema.safeParse("​").success).toBe(false);
		expect(mathsLatexSchema.safeParse(42).success).toBe(false);
	});

	it("allows at most 500 characters", () => {
		expect(MATHS_LATEX_MAX_LENGTH).toBe(500);
		expect(mathsLatexSchema.safeParse("x".repeat(500)).success).toBe(true);
		expect(mathsLatexSchema.safeParse("x".repeat(501)).error?.issues[0]?.message).toBe(
			"The answer must be at most 500 characters long.",
		);
	});

	it("refuses control and text-direction characters", () => {
		expect(mathsLatexSchema.safeParse("x\n+1").success).toBe(false);
		expect(mathsLatexSchema.safeParse("x\u0000").success).toBe(false);
		expect(mathsLatexSchema.safeParse("x‮1").success).toBe(false);
		expect(mathsLatexSchema.safeParse("x⁦").success).toBe(false);
	});
});

describe("maxGroupsSchema", () => {
	it("is a whole number from 1 to the cap, 10 by default", () => {
		expect(DEFAULT_MAX_GROUPS).toBe(10);
		expect(maxGroupsSchema.parse(1)).toBe(1);
		expect(maxGroupsSchema.parse(MAX_ANSWER_GROUPS)).toBe(50);
		for (const refused of [0, 51, 2.5, "10", null]) {
			expect(maxGroupsSchema.safeParse(refused).success).toBe(false);
		}
	});
});
