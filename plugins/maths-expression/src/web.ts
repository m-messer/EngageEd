import { defineWebPlugin } from "@engageed/plugin-sdk/web";
import { mathsExpressionDescriptor } from "./descriptor.js";
import { mathsExpressionPlugin, type MathsExpressionTypes } from "./index.js";
import {
	emptyMathsExpressionDraft,
	mathsExpressionContentFromDraft,
	type MathsExpressionDraft,
	mathsExpressionDraftFromContent,
} from "./draft.js";

/** Maths expression (ADR-013): the student types maths, which the checker compares with 1–5 accepted answers. */
export const mathsExpressionWebPlugin = defineWebPlugin<MathsExpressionTypes, MathsExpressionDraft>({
	...mathsExpressionPlugin,
	web: {
		label: mathsExpressionDescriptor.label,
		noun: "maths expression question",
		emptyDraft: emptyMathsExpressionDraft,
		toDraft: mathsExpressionDraftFromContent,
		toContent: mathsExpressionContentFromDraft,
		unavailableMessage: "The answer checker is unavailable, so the accepted answers could not be checked and the question was not saved. Try again in a moment.",
		emptyAnswer: () => ({ latex: "" }),
		resultsHideCorrect: true,
		async loadStudentComponents() {
			const [answer, feedback] = await Promise.all([
				import("./components/MathsExpressionAnswer.vue"),
				import("./components/MathsExpressionFeedback.vue"),
			]);
			return { answer: answer.default, feedback: feedback.default };
		},
		async loadInstructorComponents() {
			const [summary, editor, results] = await Promise.all([
				import("./components/MathsExpressionSummary.vue"),
				import("./components/MathsExpressionEditor.vue"),
				import("./components/MathsExpressionResults.vue"),
			]);
			return { summary: summary.default, editor: editor.default, results: results.default };
		},
	},
});
