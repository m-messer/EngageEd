import { z } from "zod";
import { idInputSchema, multilineText, questionBaseShape, questionInputBaseShape } from "./base.js";

export const MCQ_MIN_OPTIONS = 2;
export const MCQ_MAX_OPTIONS = 10;
export const MCQ_OPTION_MAX_LENGTH = 500;

export const mcqOptionTextSchema = multilineText(
	{
		required: "You must enter the option's text.",
		tooLong: `An option must be at most ${MCQ_OPTION_MAX_LENGTH} characters long.`,
	},
	MCQ_OPTION_MAX_LENGTH,
);

/**
 * One stored option. Its `id` is assigned by the server and never changes,
 * so a student's answer refers to the option whatever its text or place.
 */
export const mcqOptionSchema = z.object({
	id: z.uuid(),
	text: z.string(),
	correct: z.boolean(),
});

export type McqOption = z.infer<typeof mcqOptionSchema>;

/** The stored `content` of a multiple-choice question, as its instructor sees it. */
export const mcqContentSchema = z.object({
	options: z.array(mcqOptionSchema).min(MCQ_MIN_OPTIONS).max(MCQ_MAX_OPTIONS),
});

export type McqContent = z.infer<typeof mcqContentSchema>;

/**
 * An option as the instructor sends it. A new option has no `id`; an option
 * kept from the stored question sends its `id` back so that it keeps it.
 */
export const mcqOptionInputSchema = z.object({
	id: idInputSchema.optional(),
	text: mcqOptionTextSchema,
	correct: z.boolean({ error: "You must say whether each option is correct." }),
});

export type McqOptionInput = z.infer<typeof mcqOptionInputSchema>;

/**
 * The `content` an instructor sends: the options in display order. Any number
 * of them may be correct, including none (a poll) and all.
 */
export const mcqContentInputSchema = z.object({
	options: z
		.array(mcqOptionInputSchema, { error: "You must give the options." })
		.min(MCQ_MIN_OPTIONS, `A multiple-choice question needs at least ${MCQ_MIN_OPTIONS} options.`)
		.max(MCQ_MAX_OPTIONS, `A multiple-choice question can have at most ${MCQ_MAX_OPTIONS} options.`)
		.refine((options) => {
			const ids = options.flatMap((option) => (option.id === undefined ? [] : [option.id]));
			return new Set(ids).size === ids.length;
		}, "Each option can appear only once."),
});

export type McqContentInput = z.infer<typeof mcqContentInputSchema>;

/** A stored multiple-choice question. */
export const mcqQuestionSchema = z.object({
	...questionBaseShape,
	type: z.literal("mcq"),
	content: mcqContentSchema,
});

export type McqQuestion = z.infer<typeof mcqQuestionSchema>;

/** A multiple-choice question as the instructor sends it, to create or to replace one. */
export const mcqQuestionInputSchema = z.object({
	...questionInputBaseShape,
	type: z.literal("mcq"),
	content: mcqContentInputSchema,
});

export type McqQuestionInput = z.infer<typeof mcqQuestionInputSchema>;
