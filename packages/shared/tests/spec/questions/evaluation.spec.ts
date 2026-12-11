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
