import { defineWebPlugin } from "@engageed/plugin-sdk/web";
import { stackPlugin, type StackTypes } from "@engageed/plugin-stack";
import { emptyStackDraft, stackContentFromDraft, type StackDraft, stackDraftFromContent } from "./draft";

/**
 * STACK (ADR-013): the student types maths, which the checker compares with
 * the teacher answer by the chosen answer test. Its student answer, feedback
 * and results wrap the host kit's maths answer, feedback and grouped results
 * components; the student never sees the answer test.
 */
export const stack = defineWebPlugin<StackTypes, StackDraft>({
	...stackPlugin,
	web: {
		label: "STACK question",
		noun: "STACK question",
		emptyDraft: emptyStackDraft,
		toDraft: stackDraftFromContent,
		toContent: stackContentFromDraft,
		unavailableMessage: "The answer checker is unavailable, so the teacher answer could not be checked and the question was not saved. Try again in a moment.",
		emptyAnswer: () => ({ latex: "" }),
		async loadStudentComponents() {
			const [answer, feedback] = await Promise.all([
				import("./StackAnswer.vue"),
				import("./StackFeedback.vue"),
			]);
			return { answer: answer.default, feedback: feedback.default };
		},
		async loadInstructorComponents() {
			const [summary, editor, results] = await Promise.all([
				import("./StackSummary.vue"),
				import("./StackEditor.vue"),
				import("./StackResults.vue"),
			]);
			return { summary: summary.default, editor: editor.default, results: results.default };
		},
	},
});
