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
 * F14, slice checker-contract (ADR-015, K5): an evaluated answer holds the
 * checker's read-back as `canonical`. A check stored before the rename holds
 * it as `latex`; it is upgraded on read, never rewritten, so it parses with
 * `canonical` set from it and without the old key.
 */
describe("answerEvaluationSchema across the rename of latex to canonical", () => {
	it("reads a check stored with the old latex key as canonical", () => {
		const stored = { status: "evaluated", correct: true, groupId: GROUP_ID, latex: "2\\left(x+1\\right)" };

		expect(answerEvaluationSchema.parse(stored)).toEqual({
			status: "evaluated",
			correct: true,
			groupId: GROUP_ID,
			canonical: "2\\left(x+1\\right)",
		});
	});

	it("reads an old check whose latex is null as canonical null", () => {
		const stored = { status: "evaluated", correct: false, groupId: null, latex: null };

		expect(answerEvaluationSchema.parse(stored)).toEqual({ status: "evaluated", correct: false, groupId: null, canonical: null });
	});

	it("never gives the old key back, so a check written from what it read has canonical only", () => {
		const parsed = answerEvaluationSchema.parse({ status: "evaluated", correct: true, groupId: null, latex: "x" });

		expect(parsed).not.toHaveProperty("latex");
		expect(Object.keys(parsed).sort()).toEqual(["canonical", "correct", "groupId", "status"]);
	});

	it("keeps canonical when a stored check has both keys", () => {
		const stored = { status: "evaluated", correct: true, groupId: null, canonical: "x+1", latex: "x + 1" };

		expect(answerEvaluationSchema.parse(stored)).toEqual({ status: "evaluated", correct: true, groupId: null, canonical: "x+1" });
	});

	it("still refuses an old check whose latex is not text", () => {
		expect(answerEvaluationSchema.safeParse({ status: "evaluated", correct: true, groupId: null, latex: 42 }).success).toBe(false);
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
