import { randomUUID } from "node:crypto";
import { AnswerError, QuestionContentError } from "@engageed/plugin-sdk";
import { defineServerPlugin } from "@engageed/plugin-sdk/server";
import { mcqPlugin, type McqTypes } from "./index.js";

/** A replace sent an option id the question does not have (most often, another tab removed it). */
export const MCQ_UNKNOWN_OPTION = "One of the options no longer exists. Reload the question and try again.";

/** An answer chose an option the question does not have. */
export const MCQ_ANSWER_UNKNOWN_OPTION = "One of the options you chose is not in this question. Reload the page and try again.";

/** An answer chose several options of a question that allows only one. */
export const MCQ_ANSWER_ONE_OPTION = "You can choose only one option.";

/** An answer chose no option. */
export const MCQ_ANSWER_NO_OPTION = "You must choose an option.";

/**
 * Multiple choice on the server. Each option keeps its id for as long as it
 * exists, so a student's answer refers to the option whatever its text or
 * place. Judged against the stored options, without a checker.
 */
export const mcqServerPlugin = defineServerPlugin<McqTypes>({
	...mcqPlugin,
	server: {
		toStoredContent(input, previous) {
			// Stored ids are lower case; the input schema lower-cases what the client sends.
			const stored = new Set((previous?.options ?? []).map(({ id }) => id.toLowerCase()));
			const used = new Set<string>();
			return {
				allowMultiple: input.allowMultiple ?? false,
				options: input.options.map(({ id, text, correct }) => {
					// On create every id is the server's; on replace an id must be one of this question's.
					if (previous !== undefined && id !== undefined && !stored.has(id)) {
						throw new QuestionContentError(MCQ_UNKNOWN_OPTION);
					}
					// Keep the id only if this question has it, and only once (the input
					// schema already refuses a repeat; this does not rely on it).
					const keep = id !== undefined && stored.has(id) && !used.has(id);
					const optionId = keep ? id : randomUUID();
					used.add(optionId);
					return { id: optionId, text, correct };
				}),
			};
		},

		toStudentContent({ allowMultiple, options }) {
			return { allowMultiple, options: options.map(({ id, text }) => ({ id, text })) };
		},

		validateAnswer({ allowMultiple, options }, { optionIds }) {
			if (optionIds.length === 0) {
				throw new AnswerError(MCQ_ANSWER_NO_OPTION);
			}
			if (!allowMultiple && optionIds.length > 1) {
				throw new AnswerError(MCQ_ANSWER_ONE_OPTION);
			}
			// Both lower case: stored ids are written so, and the answer schema lower-cases what is sent.
			const ids = new Set(options.map(({ id }) => id.toLowerCase()));
			if (!optionIds.every((id) => ids.has(id.toLowerCase()))) {
				throw new AnswerError(MCQ_ANSWER_UNKNOWN_OPTION);
			}
		},
	},
});
