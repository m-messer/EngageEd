import { type McqAnswer as McqAnswerValue, type McqQuestion, mcqQuestionInputSchema, type McqStudentQuestion } from "@engageed/shared";
import { defineQuestionType, lazyEditor } from "../types";
import { emptyMcqDraft, type McqDraft, mcqContentFromDraft, mcqDraftFromQuestion } from "./draft";
import McqAnswer from "./McqAnswer.vue";
import McqFeedback from "./McqFeedback.vue";
import McqResults from "./McqResults.vue";
import McqSummary from "./McqSummary.vue";

/** Multiple choice: 2–10 options, any number of them correct (none makes it a poll). */
export const mcq = defineQuestionType<McqQuestion, McqDraft, McqStudentQuestion, McqAnswerValue>({
	type: "mcq",
	label: "Multiple choice",
	noun: "multiple-choice question",
	summary: McqSummary,
	// Loaded with the editor route, so the collection page does not carry the editor.
	editor: lazyEditor(() => import("./McqEditor.vue")),
	emptyDraft: emptyMcqDraft,
	toDraft: mcqDraftFromQuestion,
	toContent: mcqContentFromDraft,
	inputSchema: mcqQuestionInputSchema,
	answer: McqAnswer,
	emptyAnswer: () => ({ type: "mcq", optionIds: [] }),
	feedback: McqFeedback,
	results: McqResults,
});
