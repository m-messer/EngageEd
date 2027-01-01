import { defineWebPlugin } from "@engageed/plugin-sdk/web";
import { mcqDescriptor } from "./descriptor.js";
import { mcqPlugin, type McqTypes } from "./index.js";
import { emptyMcqDraft, type McqDraft, mcqContentFromDraft, mcqDraftFromQuestion } from "./draft.js";

/** Multiple choice: 2–10 options, any number of them correct (none makes it a poll). */
export const mcqWebPlugin = defineWebPlugin<McqTypes, McqDraft>({
	...mcqPlugin,
	web: {
		label: mcqDescriptor.label,
		noun: "multiple-choice question",
		emptyDraft: emptyMcqDraft,
		toDraft: (content) => mcqDraftFromQuestion({ content }),
		toContent: mcqContentFromDraft,
		emptyAnswer: () => ({ optionIds: [] }),
		resultsHideCorrect: true,
		async loadStudentComponents() {
			const [answer, feedback] = await Promise.all([
				import("./components/McqAnswer.vue"),
				import("./components/McqFeedback.vue"),
			]);
			return { answer: answer.default, feedback: feedback.default };
		},
		async loadInstructorComponents() {
			const [summary, editor, results] = await Promise.all([
				import("./components/McqSummary.vue"),
				import("./components/McqEditor.vue"),
				import("./components/McqResults.vue"),
			]);
			return { summary: summary.default, editor: editor.default, results: results.default };
		},
	},
});
export * from "./draft.js";
