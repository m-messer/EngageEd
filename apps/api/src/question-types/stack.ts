import { DEFAULT_MAX_GROUPS } from "@engageed/shared";
import type { QuestionTypeModule } from "./types";

/**
 * A STACK question (ADR-013). Whether an answer is right is the STACK
 * checker's business, in the worker after the answer is stored, under the
 * answer test the instructor chose; the API only stores the teacher answer
 * and the answer test, and has the checker read the teacher answer on save.
 */
export const stackQuestionType: QuestionTypeModule<"stack"> = {
	// Each stored answer queues an evaluate job.
	checked: true,

	toStoredContent(input) {
		// Built field by field, so nothing beyond the contract is stored, and the
		// whole content is replaced, so a replace that leaves maxGroups out goes
		// back to the default.
		return { teacherAnswer: input.teacherAnswer, answerTest: input.answerTest, maxGroups: input.maxGroups ?? DEFAULT_MAX_GROUPS };
	},

	toStudentContent() {
		// Built afresh rather than copied, so neither the teacher answer nor the answer test can slip through.
		return {};
	},

	validateAnswer() {
		// The shared answer schema has already applied the LaTeX rules, and correctness waits for the checker.
	},

	referencesToCheck(input) {
		return {
			references: [{ latex: input.teacherAnswer, name: "the teacher answer" }],
			// Algebraic equivalence, whatever test the instructor chose: the save
			// only asks whether STACK can read the teacher answer. FacForm and
			// Expanded judge how an answer is written, so a teacher answer such as
			// an unfactored expression under FacForm would fail against itself
			// although it is a fine teacher answer.
			settings: { answerTest: "AlgEquiv" },
		};
	},

	previewSettings(content) {
		// The answer test the instructor chose, which the worker reads the answer with as well.
		return { answerTest: content.answerTest };
	},
};
