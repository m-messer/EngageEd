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
		async loadStudentComponents() {
			const [answer, feedback] = await Promise.all([
				import("./McqAnswer.vue"),
				import("./McqFeedback.vue"),
			]);
			return { answer: answer.default, feedback: feedback.default };
		},
		async loadInstructorComponents() {
			const [summary, editor, results] = await Promise.all([
				import("./McqSummary.vue"),
				import("./McqEditor.vue"),
				import("./McqResults.vue"),
			]);
			return { summary: summary.default, editor: editor.default, results: results.default };
		},
	},
});
