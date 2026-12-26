import { z } from "zod";
import { feedbackBaseShape, questionBaseShape, questionInputBaseShape, resultsBaseShape, studentQuestionBaseShape } from "./base.js";

/**
 * The question-carrying schemas of the plugin contract (ADR-015), for any
 * installed type. Each holds the fields core owns and leaves the type's own
 * part to the type's plugin: core parses the envelope first, then hands the
 * rest to the plugin registry, so no schema here lists the types. F14 moves
 * the API, the worker and the web app onto these and then retires the
 * discriminated unions beside them.
 */

/** The longest question type: a plugin's id (see `PLUGIN_ID_MAX_LENGTH` in `@engageed/plugin-sdk`). */
export const QUESTION_TYPE_MAX_LENGTH = 120;

const questionTypeSchema = z
	.string({ error: "Unknown question type." })
	.min(1, "Unknown question type.")
	.max(QUESTION_TYPE_MAX_LENGTH, "Unknown question type.");

/** A stored question as the API returns it; `content` is its type's, which the type's plugin parses. */
export const questionEnvelopeSchema = z.object({
	...questionBaseShape,
	type: questionTypeSchema,
	content: z.unknown(),
});

export type QuestionEnvelope = z.infer<typeof questionEnvelopeSchema>;

/** What an instructor sends for a question of any type; the type's plugin parses `content`. */
export const questionInputEnvelopeSchema = z.object({
	...questionInputBaseShape,
	type: questionTypeSchema,
	content: z.unknown(),
});

export type QuestionInputEnvelope = z.infer<typeof questionInputEnvelopeSchema>;

/** A question as a student sees it; `content` never says which answers are correct. */
export const studentQuestionEnvelopeSchema = z.object({
	...studentQuestionBaseShape,
	type: questionTypeSchema,
	content: z.unknown(),
});

export type StudentQuestionEnvelope = z.infer<typeof studentQuestionEnvelopeSchema>;

/** A student's answer: its type beside the type's own fields. */
export const answerEnvelopeSchema = z.object({ type: questionTypeSchema }).loose();

export type AnswerEnvelope = z.infer<typeof answerEnvelopeSchema>;

/** A question's results: the fields every result has and its type, beside the type's own tally. */
export const questionResultsEnvelopeSchema = z.object({ ...resultsBaseShape, type: questionTypeSchema }).loose();

export type QuestionResultsEnvelope = z.infer<typeof questionResultsEnvelopeSchema>;

/** One student's feedback: the verdict, the explanation and the type, beside what the type shows of the right answer. */
export const questionFeedbackEnvelopeSchema = z.object({ ...feedbackBaseShape, type: questionTypeSchema }).loose();

export type QuestionFeedbackEnvelope = z.infer<typeof questionFeedbackEnvelopeSchema>;
