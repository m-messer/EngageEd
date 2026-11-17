import { randomUUID } from "node:crypto";
import type { QuestionTypeModule } from "./types";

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
			options: input.options.map(({ id, text, correct }) => {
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
