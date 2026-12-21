import { mathsExpressionPlugin, type MathsExpressionTypes } from "@engageed/plugin-maths-expression";
import { defineWebPlugin } from "@engageed/plugin-sdk/web";
import {
	emptyMathsExpressionDraft,
	mathsExpressionContentFromDraft,
	type MathsExpressionDraft,
	mathsExpressionDraftFromContent,
} from "./draft";

/** Maths expression (ADR-013): the student types maths, which the checker compares with 1–5 accepted answers. */
export const mathsExpression = defineWebPlugin<MathsExpressionTypes, MathsExpressionDraft>({
	...mathsExpressionPlugin,
	web: {
		label: "Maths expression",
		noun: "maths expression question",
		emptyDraft: emptyMathsExpressionDraft,
		toDraft: mathsExpressionDraftFromContent,
		toContent: mathsExpressionContentFromDraft,
		unavailableMessage: "The answer checker is unavailable, so the accepted answers could not be checked and the question was not saved. Try again in a moment.",
		emptyAnswer: () => ({ latex: "" }),
		async loadStudentComponents() {
			const [answer, feedback] = await Promise.all([
				import("./MathsExpressionAnswer.vue"),
				import("./MathsExpressionFeedback.vue"),
			]);
			return { answer: answer.default, feedback: feedback.default };
		},
		async loadInstructorComponents() {
			const [summary, editor, results] = await Promise.all([
				import("./MathsExpressionSummary.vue"),
				import("./MathsExpressionEditor.vue"),
				import("./MathsExpressionResults.vue"),
			]);
			return { summary: summary.default, editor: editor.default, results: results.default };
		},
	},
});
