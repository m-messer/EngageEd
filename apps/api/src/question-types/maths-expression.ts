import { DEFAULT_MAX_GROUPS } from "@engageed/shared";
import type { QuestionTypeModule } from "./types";

/**
 * A maths expression question (ADR-013). Whether an answer is right is the
 * checker's business, in the worker after the answer is stored; the API only
 * stores the accepted answers and has the checker read each of them on save.
 */
export const mathsExpressionQuestionType: QuestionTypeModule<"mathsExpression"> = {
	// Each stored answer queues an evaluate job.
	checked: true,

	toStoredContent(input) {
		// The whole content is replaced, so a replace that leaves maxGroups out goes back to the default.
		return { acceptedAnswers: [...input.acceptedAnswers], maxGroups: input.maxGroups ?? DEFAULT_MAX_GROUPS };
	},

	toStudentContent() {
		// Built afresh rather than copied, so no accepted answer can slip through.
		return {};
	},

	validateAnswer() {
		// The shared answer schema has already applied the LaTeX rules, and correctness waits for the checker.
	},

	referencesToCheck(input) {
		return {
			references: input.acceptedAnswers.map((latex, index) => ({ latex, name: `accepted answer ${index + 1}` })),
			settings: {},
		};
	},

	previewSettings() {
		return {};
	},
};
