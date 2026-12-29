import { z } from "zod";
import { feedbackBaseShape, idInputSchema, questionBaseShape, questionInputBaseShape, resultsBaseShape, studentQuestionBaseShape } from "./base.js";

/**
 * The question-carrying schemas of the plugin contract (ADR-015), for any
 * installed type. Each holds the fields core owns and leaves the type's own
 * part to the type's plugin: core parses the envelope first, then hands the
 * rest to the plugin registry, so no schema here lists the types.
 */

/** The longest question type: a plugin's id (see `PLUGIN_ID_MAX_LENGTH` in `@engageed/plugin-sdk`). */
export const QUESTION_TYPE_MAX_LENGTH = 120;

/** The 400 sentence of a question or answer whose type is missing, or not one an installed plugin provides. */
export const UNKNOWN_QUESTION_TYPE = "Unknown question type.";

const questionTypeSchema = z
	.string({ error: UNKNOWN_QUESTION_TYPE })
	.min(1, UNKNOWN_QUESTION_TYPE)
	.max(QUESTION_TYPE_MAX_LENGTH, UNKNOWN_QUESTION_TYPE);

/** A stored question as the API returns it; `content` is its type's, which the type's plugin parses. */
export const questionEnvelopeSchema = z.object({
	...questionBaseShape,
	type: questionTypeSchema,
	content: z.unknown(),
	/**
	 * Present, and true, when the content was stored by a newer version of the
	 * type's plugin than the one running (ADR-016). `content` is then as it was
	 * stored, which that plugin cannot read, so nothing may render it.
	 */
	needsNewerPlugin: z.literal(true).optional(),
});

export type QuestionEnvelope = z.infer<typeof questionEnvelopeSchema>;

/**
 * What an instructor sends for a question of any type; the type's plugin
 * parses `content`, so a missing one is refused with the plugin's message.
 */
export const questionInputEnvelopeSchema = z.object({
	...questionInputBaseShape,
	type: questionTypeSchema,
	content: z.unknown().optional(),
});

export type QuestionInputEnvelope = z.infer<typeof questionInputEnvelopeSchema>;

/** A question as a student sees it; `content` never says which answers are correct. */
export const studentQuestionEnvelopeSchema = z.object({
	...studentQuestionBaseShape,
	type: questionTypeSchema,
	content: z.unknown(),
});

export type StudentQuestionEnvelope = z.infer<typeof studentQuestionEnvelopeSchema>;

/** The 400 sentence of a missing answer, or one whose type is missing or not installed. */
export const UNKNOWN_ANSWER_TYPE = "Unknown answer type.";

/** A student's answer: its type beside the type's own fields, which the type's plugin parses. */
export const answerEnvelopeSchema = z
	.object(
		{
			type: z
				.string({ error: UNKNOWN_ANSWER_TYPE })
				.min(1, UNKNOWN_ANSWER_TYPE)
				.max(QUESTION_TYPE_MAX_LENGTH, UNKNOWN_ANSWER_TYPE),
		},
		{ error: UNKNOWN_ANSWER_TYPE },
	)
	.loose();

export type AnswerEnvelope = z.infer<typeof answerEnvelopeSchema>;

/**
 * `PUT /api/participants/me/response` request body for an answer of any
 * type: the answer's own fields are parsed next by its type's plugin.
 * `submitResponseRequestSchema` is this schema.
 */
export const submitResponseEnvelopeSchema = z
	.object({
		questionId: idInputSchema,
		answer: answerEnvelopeSchema,
	})
	.strict();

export type SubmitResponseEnvelope = z.infer<typeof submitResponseEnvelopeSchema>;

/** A question's results: the fields every result has and its type, beside the type's own tally. */
export const questionResultsEnvelopeSchema = z.object({ ...resultsBaseShape, type: questionTypeSchema }).loose();

export type QuestionResultsEnvelope = z.infer<typeof questionResultsEnvelopeSchema>;

/** One student's feedback: the verdict, the explanation and the type, beside what the type shows of the right answer. */
export const questionFeedbackEnvelopeSchema = z.object({ ...feedbackBaseShape, type: questionTypeSchema }).loose();

export type QuestionFeedbackEnvelope = z.infer<typeof questionFeedbackEnvelopeSchema>;
