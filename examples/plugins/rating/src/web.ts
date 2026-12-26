import { defineWebPlugin } from "@engageed/plugin-sdk/web";
import { emptyRatingDraft, type RatingDraft, ratingContentFromDraft, ratingDraftFromContent } from "./draft.js";
import { ratingPlugin, type RatingTypes } from "./plugin.js";

/**
 * The plugin's web entry. An archive's loader reads the default export
 * (ADR-016). Each role's components are fetched on their own, so a student's
 * page never loads the instructor's, and the page's untouched answer is none:
 * there is no `emptyAnswer`, since a rating nobody chose must not be sent.
 */
export default defineWebPlugin<RatingTypes, RatingDraft>({
	...ratingPlugin,
	web: {
		label: "Rating",
		noun: "rating question",
		emptyDraft: emptyRatingDraft,
		toDraft: ratingDraftFromContent,
		toContent: ratingContentFromDraft,
		async loadStudentComponents() {
			const [answer, feedback] = await Promise.all([import("./components/RatingAnswer.vue"), import("./components/RatingFeedback.vue")]);
			return { answer: answer.default, feedback: feedback.default };
		},
		async loadInstructorComponents() {
			const [summary, editor, results] = await Promise.all([
				import("./components/RatingSummary.vue"),
				import("./components/RatingEditor.vue"),
				import("./components/RatingResults.vue"),
			]);
			return { summary: summary.default, editor: editor.default, results: results.default };
		},
	},
});
