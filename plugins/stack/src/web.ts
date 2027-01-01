import { defineWebPlugin } from "@engageed/plugin-sdk/web";
import { stackDescriptor } from "./descriptor.js";
import { stackPlugin, type StackTypes } from "./index.js";
import { emptyStackDraft, stackContentFromDraft, type StackDraft, stackDraftFromContent } from "./draft.js";

/**
 * STACK (ADR-013): the student types maths, which the checker compares with
 * the teacher answer by the chosen answer test. Its student answer, feedback
 * and results wrap the host kit's maths answer, feedback and grouped results
 * components; the student never sees the answer test.
 */
export const stackWebPlugin = defineWebPlugin<StackTypes, StackDraft>({
	...stackPlugin,
	web: {
		label: stackDescriptor.label,
		noun: "STACK question",
		emptyDraft: emptyStackDraft,
		toDraft: stackDraftFromContent,
		toContent: stackContentFromDraft,
		unavailableMessage: "The answer checker is unavailable, so the teacher answer could not be checked and the question was not saved. Try again in a moment.",
		emptyAnswer: () => ({ latex: "" }),
		resultsHideCorrect: true,
		async loadStudentComponents() {
			const [answer, feedback] = await Promise.all([
				import("./components/StackAnswer.vue"),
				import("./components/StackFeedback.vue"),
			]);
			return { answer: answer.default, feedback: feedback.default };
		},
		async loadInstructorComponents() {
			const [summary, editor, results] = await Promise.all([
				import("./components/StackSummary.vue"),
				import("./components/StackEditor.vue"),
				import("./components/StackResults.vue"),
			]);
			return { summary: summary.default, editor: editor.default, results: results.default };
		},
	},
});
