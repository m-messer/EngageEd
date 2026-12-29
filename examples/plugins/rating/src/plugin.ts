import { defineQuestionPlugin } from "@engageed/plugin-sdk";
import {
	answerSchema,
	feedbackSchema,
	RATING_TYPE,
	resultsSchema,
	scaleSchema,
	type RatingAnswer,
	type RatingFeedback,
	type RatingResults,
	type RatingScale,
} from "./schemas.js";

export { RATING_TYPE };

/** The plugin's types, each without the `type` and the fields core adds beside it. */
export interface RatingTypes {
	Content: RatingScale;
	ContentInput: RatingScale;
	StudentContent: RatingScale;
	Answer: RatingAnswer;
	Results: RatingResults;
	Feedback: RatingFeedback;
}

/** A student rates something on a scale of whole numbers. No rating is the right one. */
export const ratingPlugin = defineQuestionPlugin<RatingTypes>({
	manifest: {
		id: RATING_TYPE,
		name: "Rating",
		version: "1.0.0",
		requires: "^1.0.0",
		publisher: "Example",
		licence: "AGPL-3.0-or-later",
		maturity: "alpha",
	},
	type: RATING_TYPE,
	shared: {
		schemas: {
			content: scaleSchema,
			contentInput: scaleSchema,
			studentContent: scaleSchema,
			answer: answerSchema,
			results: resultsSchema,
			feedback: feedbackSchema,
		},
		contentVersion: 1,
		summarise({ minimum, maximum }, entries) {
			const counts = new Map<number, number>();
			for (let value = minimum; value <= maximum; value += 1) {
				counts.set(value, 0);
			}
			let total = 0;
			let answered = 0;
			for (const { answer } of entries) {
				const count = counts.get(answer.value);
				// A rating off the scale, from before the scale was changed, belongs to no value.
				if (count !== undefined) {
					counts.set(answer.value, count + 1);
					total += answer.value;
					answered += 1;
				}
			}
			return {
				values: [...counts].map(([value, count]) => ({ value, count })),
				mean: answered === 0 ? null : total / answered,
			};
		},
		feedbackFor(_content, answer) {
			return { verdict: answer === null ? "unanswered" : "ungraded", feedback: {} };
		},
	},
});
