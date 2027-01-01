import { defineWebPlugin } from "@engageed/plugin-sdk/web";
import { shortAnswerDescriptor } from "./descriptor.js";
import { shortAnswerPlugin, type ShortAnswerTypes } from "./index.js";
import { emptyShortAnswerDraft, shortAnswerContentFromDraft, type ShortAnswerDraft, shortAnswerDraftFromContent } from "./draft.js";

/** Short answer (ADR-015): the student types a few words, which are grouped by their normalised text. */
export const shortAnswerWebPlugin = defineWebPlugin<ShortAnswerTypes, ShortAnswerDraft>({
	...shortAnswerPlugin,
	web: {
		label: shortAnswerDescriptor.label,
		noun: "short answer question",
		emptyDraft: emptyShortAnswerDraft,
		toDraft: shortAnswerDraftFromContent,
		toContent: shortAnswerContentFromDraft,
		emptyAnswer: () => ({ text: "" }),
		resultsHideCorrect: true,
		async loadStudentComponents() {
			const [answer, feedback] = await Promise.all([
				import("./components/ShortAnswerAnswer.vue"),
				import("./components/ShortAnswerFeedback.vue"),
			]);
			return { answer: answer.default, feedback: feedback.default };
		},
		async loadInstructorComponents() {
			const [summary, editor, results] = await Promise.all([
				import("./components/ShortAnswerSummary.vue"),
				import("./components/ShortAnswerEditor.vue"),
				import("./components/ShortAnswerResults.vue"),
			]);
			return { summary: summary.default, editor: editor.default, results: results.default };
		},
	},
});
