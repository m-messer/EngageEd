import { randomUUID } from "node:crypto";
import { QuestionContentError, type QuestionTypeModule } from "./types";

/** A replace sent an option id the question does not have (most often, another tab removed it). */
export const MCQ_UNKNOWN_OPTION = "One of the options no longer exists. Reload the question and try again.";

/**
 * Multiple choice. Each option keeps its id for as long as it exists, so a
 * student's answer (F8) refers to the option whatever its text or place.
 */
export const mcqQuestionType: QuestionTypeModule<"mcq"> = {
	toStoredContent(input, previous) {
		// Stored ids are lower case; the shared input schema lower-cases what the client sends.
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
};
