import { describe, expect, it } from "vitest";
import { type AnswerGroup, MAX_ANSWER_GROUPS, previewAnswerRequestSchema } from "@engageed/shared";
import {
	DEFAULT_MAX_GROUPS,
	MATHS_LATEX_MAX_LENGTH,
	mathsLatexSchema,
	maxGroupsSchema,
	summariseGrouped,
} from "../../src/maths.js";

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

	// Core checks the LaTeX of a preview request by its own copy of this rule,
	// since the shared package cannot import the kit; the two must agree.
	it("takes and refuses the same LaTeX as a student's preview request, in the same words", () => {
		const previewLatex = previewAnswerRequestSchema.shape.latex;
		const samples: unknown[] = ["  \\frac{1}{2}x ", "", "   ", "\u200b", 42, "x".repeat(500), "x".repeat(501), "x\n+1", "x\u0000", "x\u202e1"];

		for (const sample of samples) {
			const kit = mathsLatexSchema.safeParse(sample);
			const preview = previewLatex.safeParse(sample);

			expect(preview.success, JSON.stringify(sample)).toBe(kit.success);
			expect(preview.data, JSON.stringify(sample)).toBe(kit.data);
			expect(preview.error?.issues[0]?.message, JSON.stringify(sample)).toBe(kit.error?.issues[0]?.message);
		}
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

/*
 * F14, slice checker-contract (ADR-015, K4): a group holds its answer as
 * `canonical`, but the maths results on the wire keep `latex` per group, so
 * the results panel and the session:results event do not change.
 */
describe("summariseGrouped", () => {
	const groupId = "6f1c8d3a-1b2c-4d5e-8f90-1234567890ab";

	it("gives each group's canonical answer as its latex in the results", () => {
		const group = { id: groupId, position: 0, canonical: "2x+2", correct: true } as unknown as AnswerGroup;
		const entries = [{ answer: { latex: "2x + 2" }, evaluation: { status: "evaluated" as const, correct: true, groupId, canonical: "2x+2" } }];

		const summary = summariseGrouped(entries as never, [group]);

		expect(summary.groups).toEqual([{ id: groupId, latex: "2x+2", count: 1, correct: true }]);
		expect(summary.groups[0]).not.toHaveProperty("canonical");
	});
});
