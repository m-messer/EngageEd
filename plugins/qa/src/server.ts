import { AnswerError } from "@engageed/plugin-sdk";
import { defineServerPlugin } from "@engageed/plugin-sdk/server";
import { qaPlugin, type QaTypes } from "./index.js";

/**
 * The Q&A slot on the server: it stores and shows a student an empty object,
 * as the prompt is core's. Its answer schema refuses everything, so no answer
 * reaches `validateAnswer`; it refuses one all the same.
 */
export const qaServerPlugin = defineServerPlugin<QaTypes>({
	...qaPlugin,
	server: {
		toStoredContent() {
			return {};
		},

		toStudentContent() {
			return {};
		},

		validateAnswer() {
			throw new AnswerError("This question takes questions, not answers.");
		},
	},
});
