import { AnswerError } from "@engageed/plugin-sdk";
import { defineServerPlugin } from "@engageed/plugin-sdk/server";
import { ratingPlugin, type RatingTypes } from "./plugin.js";

/** An answer is a rating the question's scale does not have. */
export const RATING_OFF_THE_SCALE = "Your rating is not on this question's scale. Reload the page and try again.";

/** The plugin's server entry. An archive's loader reads the default export (ADR-016). */
export default defineServerPlugin<RatingTypes>({
	...ratingPlugin,
	server: {
		toStoredContent: (input) => input,
		toStudentContent: (content) => content,
		validateAnswer({ minimum, maximum }, { value }) {
			if (value < minimum || value > maximum) {
				throw new AnswerError(RATING_OFF_THE_SCALE);
			}
		},
	},
});
