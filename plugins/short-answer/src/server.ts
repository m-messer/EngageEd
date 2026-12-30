import { AnswerError } from "@engageed/plugin-sdk";
import { defineServerPlugin } from "@engageed/plugin-sdk/server";
import { DEFAULT_MAX_GROUPS } from "@engageed/plugin-sdk/maths";
import { shortAnswerPlugin, type ShortAnswerTypes } from "./index.js";
import { normaliseShortAnswer } from "./normalise.js";
import { SHORT_ANSWER_MAX_LENGTH } from "./schemas.js";

const SHORT_ANSWER_NOTHING_TO_MATCH = "Your answer needs a letter, a number or a symbol besides . ! and ?.";

/**
 * Short answer on the server: no checker, so nothing to judge an answer by
 * but the stored accepted answers. The schema has already checked an answer,
 * so all that is left to refuse is one that is empty under this question's
 * own options, such as only accent marks while accents are ignored.
 */
export const shortAnswerServerPlugin = defineServerPlugin<ShortAnswerTypes>({
	...shortAnswerPlugin,
	server: {
		toStoredContent(input) {
			return {
				acceptedAnswers: input.acceptedAnswers,
				caseSensitive: input.caseSensitive ?? false,
				ignoreAccents: input.ignoreAccents ?? false,
				maxGroups: input.maxGroups ?? DEFAULT_MAX_GROUPS,
			};
		},

		toStudentContent() {
			return { maxLength: SHORT_ANSWER_MAX_LENGTH };
		},

		validateAnswer(content, answer) {
			if (normaliseShortAnswer(answer.text, content) === "") {
				throw new AnswerError(SHORT_ANSWER_NOTHING_TO_MATCH);
			}
		},
	},
});
