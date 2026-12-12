/*
 * A private copy of the maths expression schemas, kept only so that the unions in
 * index.ts, which retire in the next slice, still parse the type. The package
 * does not export any of it: the type's own schemas, summariser and
 * feedbacker are in plugins/maths-expression, which depends on this package, so this package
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
 * A maths expression question (ADR-013): the student types maths, and the
 * worker checks it for equivalence with the accepted answers through the
 * type's checker (ADR-012), which runs Lambda Feedback's compareExpressions.
 */

export const MATHS_EXPRESSION_MIN_ACCEPTED_ANSWERS = 1;
export const MATHS_EXPRESSION_MAX_ACCEPTED_ANSWERS = 5;

/** One accepted answer as the instructor sends it, as LaTeX from the maths input. */
export const mathsExpressionAcceptedAnswerSchema = mathsLatex({
	required: "You must enter each accepted answer.",
	tooLong: `An accepted answer must be at most ${MATHS_LATEX_MAX_LENGTH} characters long.`,
});

/** The stored `content` of a maths expression question, as its instructor sees it. */
export const mathsExpressionContentSchema = z.object({
	/** LaTeX; a student's answer equivalent to any of them is correct. */
	acceptedAnswers: z.array(z.string()).min(MATHS_EXPRESSION_MIN_ACCEPTED_ANSWERS).max(MATHS_EXPRESSION_MAX_ACCEPTED_ANSWERS),
	maxGroups: maxGroupsSchema.default(DEFAULT_MAX_GROUPS),
});

export type MathsExpressionContent = z.infer<typeof mathsExpressionContentSchema>;

/**
 * The `content` an instructor sends. Whether the checker can read each
 * accepted answer is checked by the API when it saves. Leaving out
 * `maxGroups` stores `DEFAULT_MAX_GROUPS`; it is left optional here, not
 * defaulted, so a client's body is sent as the client built it.
 */
export const mathsExpressionContentInputSchema = z.object({
	acceptedAnswers: z
		.array(mathsExpressionAcceptedAnswerSchema, { error: "You must give the accepted answers." })
		.min(MATHS_EXPRESSION_MIN_ACCEPTED_ANSWERS, "A maths expression question needs at least one accepted answer.")
		.max(
			MATHS_EXPRESSION_MAX_ACCEPTED_ANSWERS,
			`A maths expression question can have at most ${MATHS_EXPRESSION_MAX_ACCEPTED_ANSWERS} accepted answers.`,
		)
		.refine((answers) => new Set(answers).size === answers.length, "Each accepted answer can appear only once."),
	maxGroups: maxGroupsSchema.optional(),
});

export type MathsExpressionContentInput = z.infer<typeof mathsExpressionContentInputSchema>;

/** A stored maths expression question. */
export const mathsExpressionQuestionSchema = z.object({
	...questionBaseShape,
	type: z.literal("mathsExpression"),
	content: mathsExpressionContentSchema,
});

export type MathsExpressionQuestion = z.infer<typeof mathsExpressionQuestionSchema>;

/** A maths expression question as the instructor sends it, to create or to replace one. */
export const mathsExpressionQuestionInputSchema = z.object({
	...questionInputBaseShape,
	type: z.literal("mathsExpression"),
	content: mathsExpressionContentInputSchema,
});

export type MathsExpressionQuestionInput = z.infer<typeof mathsExpressionQuestionInputSchema>;

/**
 * The `content` of a maths expression question as a student sees it:
 * nothing, so never an accepted answer. Strict, so a client refuses content
 * that would give one away.
 */
export const mathsExpressionStudentContentSchema = z.object({}).strict();

export type MathsExpressionStudentContent = z.infer<typeof mathsExpressionStudentContentSchema>;

/** A maths expression question as a student sees it. */
export const mathsExpressionStudentQuestionSchema = z.object({
	...studentQuestionBaseShape,
	type: z.literal("mathsExpression"),
	content: mathsExpressionStudentContentSchema,
});

export type MathsExpressionStudentQuestion = z.infer<typeof mathsExpressionStudentQuestionSchema>;

/** A student's answer: LaTeX from the maths input. */
export const mathsExpressionAnswerSchema = z
	.object({
		type: z.literal("mathsExpression"),
		latex: mathsLatexSchema,
	})
	.strict();

export type MathsExpressionAnswer = z.infer<typeof mathsExpressionAnswerSchema>;

/** A maths expression question's results: its answer groups and the answers in none of them. */
export const mathsExpressionResultsSchema = z.object({
	...resultsBaseShape,
	type: z.literal("mathsExpression"),
	...groupedResultsShape,
});

export type MathsExpressionResults = z.infer<typeof mathsExpressionResultsSchema>;

/** A maths expression question's feedback to one student once its answer is revealed. */
export const mathsExpressionFeedbackSchema = z.object({
	...feedbackBaseShape,
	type: z.literal("mathsExpression"),
	...groupedFeedbackShape,
});

export type MathsExpressionFeedback = z.infer<typeof mathsExpressionFeedbackSchema>;

/** One stored answer to a maths expression question and its stored check (null: not checked yet). */
export type MathsExpressionEntry = ResponseEntry<MathsExpressionAnswer>;

/**
 * Tallies answers to a maths expression question from their stored checks,
 * never calling a checker (ADR-013). An answer counts in exactly one place:
 * not checked yet in `checkingCount`; a failed check in `uncheckedCount`; a
 * check whose group is one of `groups` in that group's `count`; any other
 * check (group null, beyond the cap, or a group not given) in `otherCount`.
 * Every group given is listed, with a count of zero when no answer is in it,
 * so the seeded accepted answers always show; they are ordered by count,
 * highest first, then by position. Each group's `latex` and `correct` are
 * the group's own. Pure, so the worker's push and the API's read agree.
 */
export function summariseMathsExpression(
	content: MathsExpressionContent,
	entries: readonly MathsExpressionEntry[],
	groups: readonly AnswerGroup[],
): Pick<MathsExpressionResults, "type" | "groups" | "otherCount" | "checkingCount" | "uncheckedCount"> {
	return { type: "mathsExpression", ...summariseGrouped(entries, groups) };
}

/**
 * One student's feedback on a maths expression question, without the
 * explanation the caller adds (ADR-011). With no answer the verdict is
 * `unanswered`; with an answer not checked yet it is `checking`; with a
 * failed check it is `ungraded` and `checkFailed` is true; otherwise it is
 * `correct` or `incorrect` from the stored check. `checkFailed` is false
 * whenever the check did not fail. `acceptedAnswers` is the content's, in
 * order, whatever the verdict. `groups` does not change the feedback; it is
 * passed as to every type with a checker. Pure, like
 * `summariseMathsExpression`.
 */
export function feedbackForMathsExpression(
	content: MathsExpressionContent,
	answer: MathsExpressionAnswer | null,
	evaluation: AnswerEvaluation | null,
	groups: readonly AnswerGroup[],
): Omit<MathsExpressionFeedback, "explanation"> {
	return { type: "mathsExpression", ...groupedVerdict(answer !== null, evaluation), acceptedAnswers: [...content.acceptedAnswers] };
}
