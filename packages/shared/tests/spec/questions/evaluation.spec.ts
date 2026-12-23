import { describe, expect, it } from "vitest";
import { answerEvaluationSchema, answerGroupSchema, MAX_ANSWER_GROUPS } from "../../../src/questions/evaluation.js";

const GROUP_ID = "6f1c8d3a-1b2c-4d5e-8f90-1234567890ab";

describe("answerEvaluationSchema", () => {
	it("holds a check that gave a verdict, with its group or none", () => {
		const evaluated = { status: "evaluated", correct: true, groupId: GROUP_ID, canonical: "x+1" };
		expect(answerEvaluationSchema.parse(evaluated)).toEqual(evaluated);
		const other = { status: "evaluated", correct: false, groupId: null, canonical: null };
		expect(answerEvaluationSchema.parse(other)).toEqual(other);
		expect(answerEvaluationSchema.safeParse({ ...evaluated, groupId: "nope" }).success).toBe(false);
		expect(answerEvaluationSchema.safeParse({ status: "evaluated", groupId: null, canonical: null }).success).toBe(false);
	});

	it("holds a check that failed, and why", () => {
		for (const reason of ["timeout", "unavailable", "rejected"]) {
			expect(answerEvaluationSchema.parse({ status: "failed", reason })).toEqual({ status: "failed", reason });
		}
		expect(answerEvaluationSchema.safeParse({ status: "failed", reason: "wrong" }).success).toBe(false);
		expect(answerEvaluationSchema.safeParse({ status: "pending" }).success).toBe(false);
	});
});

describe("answerGroupSchema", () => {
	it("holds a group at a position below the cap", () => {
		const group = { id: GROUP_ID, position: 0, canonical: "\\frac{1}{2}", correct: true };
		expect(answerGroupSchema.parse(group)).toEqual(group);
		expect(answerGroupSchema.parse({ ...group, position: MAX_ANSWER_GROUPS - 1 }).position).toBe(49);
		expect(answerGroupSchema.safeParse({ ...group, position: MAX_ANSWER_GROUPS }).success).toBe(false);
		expect(answerGroupSchema.safeParse({ ...group, position: -1 }).success).toBe(false);
	});

	it("caps a question at 50 groups", () => {
		expect(MAX_ANSWER_GROUPS).toBe(50);
	});
});

/*
 * F14, slice checker-contract (ADR-015): an evaluated answer holds the
 * checker's read-back as `canonical`, and nothing reads another name for it.
 */
describe("answerEvaluationSchema's read-back", () => {
	it("takes canonical, text or null", () => {
		const check = { status: "evaluated", correct: true, groupId: GROUP_ID };

		expect(answerEvaluationSchema.parse({ ...check, canonical: "x+1" })).toEqual({ ...check, canonical: "x+1" });
		expect(answerEvaluationSchema.parse({ ...check, canonical: null })).toEqual({ ...check, canonical: null });
	});

	it("refuses a check that holds only latex", () => {
		expect(answerEvaluationSchema.safeParse({ status: "evaluated", correct: true, groupId: null, latex: "x" }).success).toBe(false);
	});

	it("leaves a failed check as it is", () => {
		expect(answerEvaluationSchema.parse({ status: "failed", reason: "timeout" })).toEqual({ status: "failed", reason: "timeout" });
	});
});

describe("answerGroupSchema after the rename (ADR-015, K4)", () => {
	it("holds the group's answer as canonical, not latex", () => {
		const parsed = answerGroupSchema.parse({ id: GROUP_ID, position: 0, canonical: "x+1", correct: false });

		expect(parsed).toEqual({ id: GROUP_ID, position: 0, canonical: "x+1", correct: false });
		expect(answerGroupSchema.safeParse({ id: GROUP_ID, position: 0, latex: "x+1", correct: false }).success).toBe(false);
	});
});
