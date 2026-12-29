import { z } from "zod";

/** The plugin's id, which is also its question type (ADR-015). */
export const RATING_TYPE = "org.example.rating";

export const RATING_LOWEST = 0;
export const RATING_HIGHEST = 10;
export const RATING_LABEL_MAX_LENGTH = 60;

const SCALE_END_MESSAGE = `An end of the scale must be a whole number from ${RATING_LOWEST} to ${RATING_HIGHEST}.`;

function scaleEnd() {
	return z
		.number({ error: SCALE_END_MESSAGE })
		.int(SCALE_END_MESSAGE)
		.min(RATING_LOWEST, SCALE_END_MESSAGE)
		.max(RATING_HIGHEST, SCALE_END_MESSAGE);
}

/** The lowest rating a student can give. Its own schema is the editor's rule for the field. */
export const minimumSchema = scaleEnd();

/** The highest rating a student can give. */
export const maximumSchema = scaleEnd();

/** What an end of the scale means, such as "Never". It may be empty. */
export const labelSchema = z
	.string({ error: "A label must be text." })
	.trim()
	.max(RATING_LABEL_MAX_LENGTH, `A label must be at most ${RATING_LABEL_MAX_LENGTH} characters long.`)
	.default("");

/** The scale a question asks its rating on: what instructors send, what is stored and what students see. */
export const scaleSchema = z
	.object({
		minimum: minimumSchema,
		maximum: maximumSchema,
		minimumLabel: labelSchema,
		maximumLabel: labelSchema,
	})
	.refine(({ minimum, maximum }) => minimum < maximum, { error: "The highest rating must be more than the lowest.", path: ["maximum"] });

export type RatingScale = z.infer<typeof scaleSchema>;

/** A student's answer: one whole number. Whether it is on the question's scale depends on the question. */
export const answerSchema = z.strictObject({
	value: z.number({ error: "You must choose a rating." }).int("You must choose a whole number."),
});

export type RatingAnswer = z.infer<typeof answerSchema>;

/** How many students chose a value. */
const valueCountSchema = z.strictObject({ value: z.number().int(), count: z.number().int().min(0) });

/** The results: a count for each value on the scale, and their mean, which is null before anyone answers. */
export const resultsSchema = z.strictObject({
	values: z.array(valueCountSchema),
	mean: z.number().nullable(),
});

export type RatingResults = z.infer<typeof resultsSchema>;

/** A rating is never right or wrong, so there is nothing to show beside the verdict. */
export const feedbackSchema = z.strictObject({});

export type RatingFeedback = z.infer<typeof feedbackSchema>;
