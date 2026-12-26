import { z } from "zod";

/**
 * Stored checks of answers and the groups of equivalent answers (ADR-013).
 * Only question types with a checker (ADR-012) have them; for any other type
 * a response's evaluation stays null and its question has no groups.
 */

/**
 * The most answer groups one question has in one session, the seeded
 * accepted answers included. An answer equivalent to none of them once the
 * cap is reached counts as "Other".
 */
export const MAX_ANSWER_GROUPS = 50;

/** Why a check could not give a verdict. None of them ever marks an answer incorrect. */
export const evaluationFailureReasonSchema = z.enum([
	/** The checker did not answer within its time limit. Not retried. */
	"timeout",
	/** The checker could not be reached or answered with an error, after the retries. */
	"unavailable",
	/** The checker could not read the answer, for example LaTeX it cannot parse. */
	"rejected",
]);

export type EvaluationFailureReason = z.infer<typeof evaluationFailureReasonSchema>;

/** A check that gave a verdict, and the group the answer joined. */
export const evaluatedAnswerSchema = z.object({
	status: z.literal("evaluated"),
	/** Whether the answer matches one of the references (the accepted or teacher answers). */
	correct: z.boolean(),
	/** The answer group it joined, or null when it counts as "Other" (the cap was reached). */
	groupId: z.uuid().nullable(),
	/** The answer as the checker read it back, in the type's own notation, or null when the checker gives none. */
	canonical: z.string().nullable(),
});

export type EvaluatedAnswer = z.infer<typeof evaluatedAnswerSchema>;

/** A check that could not give a verdict: the answer shows as "could not check". */
export const failedEvaluationSchema = z.object({
	status: z.literal("failed"),
	reason: evaluationFailureReasonSchema,
});

export type FailedEvaluation = z.infer<typeof failedEvaluationSchema>;

/**
 * `responses.evaluation`: the stored check of one answer. A response whose
 * evaluation is null has not been checked yet ("checking").
 */
export const answerEvaluationSchema = z.discriminatedUnion("status", [evaluatedAnswerSchema, failedEvaluationSchema]);

export type AnswerEvaluation = z.infer<typeof answerEvaluationSchema>;

/**
 * One group of equivalent answers to a question in a session. The accepted
 * (or teacher) answers seed the first groups, correct; a new answer that is
 * equivalent to none of the groups starts one at the next position.
 */
export const answerGroupSchema = z.object({
	id: z.uuid(),
	/** Zero-based, unique within the question in the session, in the order the groups were made. */
	position: z
		.number()
		.int()
		.min(0)
		.max(MAX_ANSWER_GROUPS - 1),
	/** The answer that started the group, in the type's own notation, shown for the whole group. */
	canonical: z.string(),
	/** Whether the answers in the group are correct. */
	correct: z.boolean(),
});

export type AnswerGroup = z.infer<typeof answerGroupSchema>;

/**
 * One stored answer and its stored check, as the pure summarisers read them.
 * The evaluation is null when the answer has not been checked yet, and
 * always for a type without a checker.
 */
export type ResponseEntry<AnswerOfType> = { answer: AnswerOfType; evaluation: AnswerEvaluation | null };
