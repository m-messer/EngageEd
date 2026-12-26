import { mathsExpressionServerPlugin } from "@engageed/plugins";
import type { QuestionTypeModule } from "./types";

const { server, checked } = mathsExpressionServerPlugin;
if (checked === undefined) {
	throw new Error("The plugin has no checker part, but the API's module for its type needs one.");
}

/**
 * A maths expression question (ADR-013), as the maths expression plugin has
 * it (ADR-015). The API keeps its own module shape until the registry
 * replaces it.
 */
export const mathsExpressionQuestionType: QuestionTypeModule<"mathsExpression"> = {
	// Each stored answer queues an evaluate job.
	checked: true,
	toStoredContent: (input, previous) => server.toStoredContent(input, previous),
	toStudentContent: (content) => server.toStudentContent(content),
	validateAnswer: (content, answer) => server.validateAnswer(content, answer),

	referencesToCheck(input) {
		const { references, settings } = checked.referencesToCheck(input);
		return { references: references.map(({ value, name }) => ({ latex: value, name })), settings };
	},

	previewSettings: (content) => checked.previewSettings(content),
};
