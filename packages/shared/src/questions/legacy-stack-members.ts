/*
 * A private copy of the STACK schemas, kept only so that the unions in
 * index.ts, which retire in the next slice, still parse the type. The package
 * does not export any of it: the type's own schemas, summariser and
 * feedbacker are in plugins/stack, which depends on this package, so this package
 * cannot import them. Delete this file with the unions.
 */

import { z } from "zod";
import {
	feedbackBaseShape,
	questionBaseShape,
	questionInputBaseShape,
	resultsBaseShape,
	studentQuestionBaseShape,
} from "./base.js";
import type { AnswerEvaluation, AnswerGroup, ResponseEntry } from "./evaluation.js";
import {
	DEFAULT_MAX_GROUPS,
	groupedFeedbackShape,
	groupedVerdict,
	groupedResultsShape,
	MATHS_LATEX_MAX_LENGTH,
	mathsLatex,
	mathsLatexSchema,
	maxGroupsSchema,
	summariseGrouped,
} from "./legacy-grouped.js";

/**
 * A STACK question (ADR-013): the student types maths, and the worker checks
 * it against the teacher answer with the chosen STACK answer test through
 * the type's checker (ADR-012), which runs the STACK API on Maxima.
 */

/**
 * The STACK answer tests an instructor can choose: algebraic equivalence,
 * equal up to commutativity and associativity, factorised, and expanded.
 */
export const STACK_ANSWER_TESTS = ["AlgEquiv", "EqualComAss", "FacForm", "Expanded"] as const;

export const stackAnswerTestSchema = z.enum(STACK_ANSWER_TESTS, { error: "You must choose an answer test." });

export type StackAnswerTest = z.infer<typeof stackAnswerTestSchema>;

/** The teacher answer as the instructor sends it, as LaTeX from the maths input. */
export const stackTeacherAnswerSchema = mathsLatex({
	required: "You must enter the teacher answer.",
	tooLong: `The teacher answer must be at most ${MATHS_LATEX_MAX_LENGTH} characters long.`,
});

/** The stored `content` of a STACK question, as its instructor sees it. */
export const stackContentSchema = z.object({
	/** LaTeX; a student's answer passing the answer test against it is correct. */
	teacherAnswer: z.string(),
	answerTest: stackAnswerTestSchema,
	maxGroups: maxGroupsSchema.default(DEFAULT_MAX_GROUPS),
});

export type StackContent = z.infer<typeof stackContentSchema>;

/**
 * The `content` an instructor sends. Whether the checker can read the
 * teacher answer is checked by the API when it saves. Leaving out
 * `maxGroups` stores `DEFAULT_MAX_GROUPS`; it is left optional here, not
 * defaulted, so a client's body is sent as the client built it.
 */
export const stackContentInputSchema = z.object({
	teacherAnswer: stackTeacherAnswerSchema,
	answerTest: stackAnswerTestSchema,
	maxGroups: maxGroupsSchema.optional(),
});

export type StackContentInput = z.infer<typeof stackContentInputSchema>;

/** A stored STACK question. */
export const stackQuestionSchema = z.object({
	...questionBaseShape,
	type: z.literal("stack"),
	content: stackContentSchema,
});

export type StackQuestion = z.infer<typeof stackQuestionSchema>;

/** A STACK question as the instructor sends it, to create or to replace one. */
export const stackQuestionInputSchema = z.object({
	...questionInputBaseShape,
	type: z.literal("stack"),
	content: stackContentInputSchema,
});

export type StackQuestionInput = z.infer<typeof stackQuestionInputSchema>;

/**
 * The `content` of a STACK question as a student sees it: nothing, so never
 * the teacher answer or the answer test. Strict, so a client refuses content
 * that would give them away.
 */
export const stackStudentContentSchema = z.object({}).strict();

export type StackStudentContent = z.infer<typeof stackStudentContentSchema>;

/** A STACK question as a student sees it. */
export const stackStudentQuestionSchema = z.object({
	...studentQuestionBaseShape,
	type: z.literal("stack"),
	content: stackStudentContentSchema,
});

export type StackStudentQuestion = z.infer<typeof stackStudentQuestionSchema>;

/** A student's answer: LaTeX from the maths input. */
export const stackAnswerSchema = z
	.object({
		type: z.literal("stack"),
		latex: mathsLatexSchema,
	})
	.strict();

export type StackAnswer = z.infer<typeof stackAnswerSchema>;

/** A STACK question's results: its answer groups and the answers in none of them. */
export const stackResultsSchema = z.object({
	...resultsBaseShape,
	type: z.literal("stack"),
	...groupedResultsShape,
});

export type StackResults = z.infer<typeof stackResultsSchema>;

/**
 * A STACK question's feedback to one student once its answer is revealed.
 * `acceptedAnswers` holds the teacher answer alone, so the student's page
 * shows both maths types' feedback the same way.
 */
export const stackFeedbackSchema = z.object({
	...feedbackBaseShape,
	type: z.literal("stack"),
	...groupedFeedbackShape,
});

export type StackFeedback = z.infer<typeof stackFeedbackSchema>;

/** One stored answer to a STACK question and its stored check (null: not checked yet). */
export type StackEntry = ResponseEntry<StackAnswer>;

/**
 * Tallies answers to a STACK question from their stored checks, never
 * calling a checker (ADR-013), by the same rules as
 * `summariseMathsExpression`: an answer counts in exactly one of a group,
 * `otherCount`, `checkingCount` or `uncheckedCount`, and every group given is
 * listed, by count, highest first, then by position. Pure, so the worker's
 * push and the API's read agree.
 */
export function summariseStack(
	content: StackContent,
	entries: readonly StackEntry[],
	groups: readonly AnswerGroup[],
): Pick<StackResults, "type" | "groups" | "otherCount" | "checkingCount" | "uncheckedCount"> {
	return { type: "stack", ...summariseGrouped(entries, groups) };
}

/**
 * One student's feedback on a STACK question, without the explanation the
 * caller adds (ADR-011), by the same rules as `feedbackForMathsExpression`:
 * `unanswered`, `checking`, `ungraded` with `checkFailed`, or `correct` or
 * `incorrect` from the stored check. `acceptedAnswers` is the teacher answer
 * as a one-element list, whatever the verdict; the answer test is not shown.
 * Pure, like `summariseStack`.
 */
export function feedbackForStack(
	content: StackContent,
	answer: StackAnswer | null,
	evaluation: AnswerEvaluation | null,
	groups: readonly AnswerGroup[],
): Omit<StackFeedback, "explanation"> {
	return { type: "stack", ...groupedVerdict(answer !== null, evaluation), acceptedAnswers: [content.teacherAnswer] };
}
