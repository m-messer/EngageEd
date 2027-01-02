import { defineWebPlugin } from "@engageed/plugin-sdk/web";
import { qaDescriptor } from "./descriptor.js";
import { qaPlugin, type QaTypes } from "./index.js";

/** A Q&A slot has nothing of its own to edit, so its draft is an empty object. */
type QaDraft = Record<string, never>;

/**
 * The Q&A slot (F18) in the browser. Core shows a slot's prompt and its own
 * Q&A panel; these components only say where the questions go.
 */
export const qaWebPlugin = defineWebPlugin<QaTypes, QaDraft>({
	...qaPlugin,
	web: {
		label: qaDescriptor.label,
		noun: "Q&A slot",
		// Its results draw no correctness and no groups, so they may show before the answer is revealed (ADR-017).
		resultsHideCorrect: true,
		emptyDraft: () => ({}),
		toDraft: () => ({}),
		toContent: () => ({}),
		async loadStudentComponents() {
			const [answer, feedback] = await Promise.all([import("./components/QaAnswer.vue"), import("./components/QaFeedback.vue")]);
			return { answer: answer.default, feedback: feedback.default };
		},
		async loadInstructorComponents() {
			const [summary, editor, results] = await Promise.all([
				import("./components/QaSummary.vue"),
				import("./components/QaEditor.vue"),
				import("./components/QaResults.vue"),
			]);
			return { summary: summary.default, editor: editor.default, results: results.default };
		},
	},
});
