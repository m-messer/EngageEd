import { defineWebPlugin } from "@engageed/plugin-sdk/web";
import { mcqPlugin, type McqTypes } from "./index.js";
import { emptyMcqDraft, type McqDraft, mcqContentFromDraft, mcqDraftFromQuestion } from "./draft.js";

/** Multiple choice: 2–10 options, any number of them correct (none makes it a poll). */
export const mcqWebPlugin = defineWebPlugin<McqTypes, McqDraft>({
	...mcqPlugin,
	web: {
		label: "Multiple choice",
		noun: "multiple-choice question",
		emptyDraft: emptyMcqDraft,
		toDraft: (content) => mcqDraftFromQuestion({ content }),
		toContent: mcqContentFromDraft,
		emptyAnswer: () => ({ optionIds: [] }),
		async load() {
			const [summary, editor, answer, feedback, results] = await Promise.all([
				import("./components/McqSummary.vue"),
				import("./components/McqEditor.vue"),
				import("./components/McqAnswer.vue"),
				import("./components/McqFeedback.vue"),
				import("./components/McqResults.vue"),
			]);
			return { summary: summary.default, editor: editor.default, answer: answer.default, feedback: feedback.default, results: results.default };
		},
	},
});
export * from "./draft.js";
