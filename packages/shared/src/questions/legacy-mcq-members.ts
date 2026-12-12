/*
 * A private copy of the multiple-choice schemas, kept only so that the
 * unions in index.ts, which retire in the slice that moves the maths types,
 * still parse multiple choice. The package does not export any of it: the
 * type's own schemas, summariser and feedbacker are in plugins/mcq, which
 * depends on this package, so this package cannot import them. Delete this
 * file with the unions.
 */

import { z } from "zod";
import {
	feedbackBaseShape,
	type FeedbackVerdict,
	idInputSchema,
	multilineText,
	questionBaseShape,
	questionInputBaseShape,
	resultsBaseShape,
	studentQuestionBaseShape,
} from "./base.js";
import type { ResponseEntry } from "./evaluation.js";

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

/**
 * Whether a student may choose more than one option ("select all that
 * apply") rather than exactly one. Questions stored before it existed are
 * single choice.
 */
const allowMultipleSchema = z.boolean({ error: "You must say whether students can choose more than one option." });

/** The stored `content` of a multiple-choice question, as its instructor sees it. */
export const mcqContentSchema = z.object({
	allowMultiple: allowMultipleSchema.default(false),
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
 * of them may be correct, including none (a poll) and all. Leaving out
 * `allowMultiple` means single choice; it is left optional here, not
 * defaulted, so a client's body is sent as the client built it.
 */
export const mcqContentInputSchema = z.object({
	allowMultiple: allowMultipleSchema.optional(),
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

/** An option as a student sees it: never whether it is correct. */
export const mcqStudentOptionSchema = z.object({
	id: z.uuid(),
	text: z.string(),
});

export type McqStudentOption = z.infer<typeof mcqStudentOptionSchema>;

/** The `content` of a multiple-choice question as a student sees it. Parsing stored content strips `correct`. */
export const mcqStudentContentSchema = z.object({
	allowMultiple: z.boolean(),
	options: z.array(mcqStudentOptionSchema),
});

export type McqStudentContent = z.infer<typeof mcqStudentContentSchema>;

/** A multiple-choice question as a student sees it. */
export const mcqStudentQuestionSchema = z.object({
	...studentQuestionBaseShape,
	type: z.literal("mcq"),
	content: mcqStudentContentSchema,
});

export type McqStudentQuestion = z.infer<typeof mcqStudentQuestionSchema>;

/**
 * A student's answer: the ids of the options they chose. Whether each id is
 * one of the question's options, and whether more than one may be chosen
 * (`allowMultiple`), depends on the question and is checked by the API.
 */
export const mcqAnswerSchema = z
	.object({
		type: z.literal("mcq"),
		optionIds: z
			.array(idInputSchema, { error: "You must choose an option." })
			.min(1, "You must choose an option.")
			.max(MCQ_MAX_OPTIONS, `You can choose at most ${MCQ_MAX_OPTIONS} options.`)
			.refine((ids) => new Set(ids).size === ids.length, "Each option can be chosen only once."),
	})
	.strict();

export type McqAnswer = z.infer<typeof mcqAnswerSchema>;

/** One option's tally: how many participants chose it. */
export const mcqOptionResultSchema = z.object({
	optionId: z.uuid(),
	count: z.number().int().min(0),
});

export type McqOptionResult = z.infer<typeof mcqOptionResultSchema>;

/** A multiple-choice question's results: a count for every option, in display order. */
export const mcqResultsSchema = z.object({
	...resultsBaseShape,
	type: z.literal("mcq"),
	options: z.array(mcqOptionResultSchema),
});

export type McqResults = z.infer<typeof mcqResultsSchema>;

/**
 * A multiple-choice question's feedback to one student once its answer is
 * revealed: which options are correct, in display order. The student's page
 * already has their own answer to mark their choices.
 */
export const mcqFeedbackSchema = z.object({
	...feedbackBaseShape,
	type: z.literal("mcq"),
	correctOptionIds: z.array(z.uuid()),
});

export type McqFeedback = z.infer<typeof mcqFeedbackSchema>;

/**
 * Tallies answers to a multiple-choice question: one count per option, in
 * display order, zero included. An id that is not one of the question's
 * options is ignored, and an id repeated within one answer counts once.
 * Multiple choice has no checker, so each entry's evaluation is ignored, as
 * are the answer groups the registry passes to every type. Pure, so the
 * worker's push and the API's read agree.
 */
export function summariseMcq(
	content: McqContent,
	entries: readonly ResponseEntry<McqAnswer>[],
): Pick<McqResults, "type" | "options"> {
	const counts = new Map(content.options.map((option) => [option.id, 0]));
	for (const { answer } of entries) {
		for (const optionId of new Set(answer.optionIds)) {
			const count = counts.get(optionId);
			if (count !== undefined) {
				counts.set(optionId, count + 1);
			}
		}
	}
	return {
		type: "mcq",
		options: content.options.map((option) => ({ optionId: option.id, count: counts.get(option.id) ?? 0 })),
	};
}

/**
 * One student's feedback on a multiple-choice question, without the
 * explanation the caller adds (ADR-011). An id the question does not have
 * counts as a wrong choice. Multiple choice has no checker, so it ignores
 * the evaluation and the groups the registry passes to every type. Pure,
 * like `summariseMcq`.
 */
export function feedbackForMcq(content: McqContent, answer: McqAnswer | null): Omit<McqFeedback, "explanation"> {
	const correctOptionIds = content.options.filter((option) => option.correct).map((option) => option.id);
	return { type: "mcq", verdict: mcqVerdict(content.allowMultiple, correctOptionIds, answer), correctOptionIds };
}

/**
 * Single choice is right when the chosen option is right. Select-all is right
 * only for exactly the right set, and partly right when it has some of it.
 */
function mcqVerdict(allowMultiple: boolean, correctOptionIds: readonly string[], answer: McqAnswer | null): FeedbackVerdict {
	if (answer === null) {
		return "unanswered";
	}
	if (correctOptionIds.length === 0) {
		return "ungraded";
	}
	const correct = new Set(correctOptionIds);
	const chosen = new Set(answer.optionIds);
	const chosenCorrect = [...chosen].filter((optionId) => correct.has(optionId)).length;
	if (chosenCorrect === 0) {
		return "incorrect";
	}
	if (chosenCorrect === chosen.size && (!allowMultiple || chosenCorrect === correct.size)) {
		return "correct";
	}
	return allowMultiple ? "partlyCorrect" : "incorrect";
}
