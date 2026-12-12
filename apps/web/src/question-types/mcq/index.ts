import { mcqPlugin, type McqTypes } from "@engageed/plugin-mcq";
import { defineWebPlugin } from "@engageed/plugin-sdk/web";
import { emptyMcqDraft, type McqDraft, mcqContentFromDraft, mcqDraftFromQuestion } from "./draft";

/** Multiple choice: 2–10 options, any number of them correct (none makes it a poll). */
export const mcq = defineWebPlugin<McqTypes, McqDraft>({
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
				import("./McqSummary.vue"),
				import("./McqEditor.vue"),
				import("./McqAnswer.vue"),
				import("./McqFeedback.vue"),
				import("./McqResults.vue"),
			]);
			return { summary: summary.default, editor: editor.default, answer: answer.default, feedback: feedback.default, results: results.default };
		},
	},
});
