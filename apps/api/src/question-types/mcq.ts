import { mcqServerPlugin } from "@engageed/plugins";
import type { QuestionTypeModule } from "./types";

export {
	MCQ_ANSWER_NO_OPTION,
	MCQ_ANSWER_ONE_OPTION,
	MCQ_ANSWER_UNKNOWN_OPTION,
	MCQ_UNKNOWN_OPTION,
} from "@engageed/plugin-mcq/server";

const { server } = mcqServerPlugin;

/**
 * Multiple choice, as the mcq plugin's server part has it (ADR-015). The API
 * keeps its own module shape until the registry replaces it.
 */
export const mcqQuestionType: QuestionTypeModule<"mcq"> = {
	// Judged against the stored options, without a checker.
	checked: false,
	toStoredContent: (input, previous) => server.toStoredContent(input, previous),
	toStudentContent: (content) => server.toStudentContent(content),
	validateAnswer: (content, answer) => server.validateAnswer(content, answer),
};
