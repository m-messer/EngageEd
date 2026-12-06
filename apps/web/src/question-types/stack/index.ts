import {
	type StackAnswer as StackAnswerValue,
	type StackQuestion,
	stackQuestionInputSchema,
	type StackStudentQuestion,
} from "@engageed/shared";
import { defineQuestionType, lazyEditor } from "../types";
import { emptyStackDraft, stackContentFromDraft, type StackDraft, stackDraftFromQuestion } from "./draft";
import StackAnswer from "./StackAnswer.vue";
import StackFeedback from "./StackFeedback.vue";
import StackResults from "./StackResults.vue";
import StackSummary from "./StackSummary.vue";

/**
 * STACK (ADR-013): the student types maths, which the checker compares with
 * the teacher answer by the chosen answer test. Its student answer, feedback
 * and results wrap the core maths answer, feedback and grouped results
 * components; the student never sees the answer test.
 */
export const stack = defineQuestionType<StackQuestion, StackDraft, StackStudentQuestion, StackAnswerValue>({
	type: "stack",
	label: "STACK question",
	noun: "STACK question",
	summary: StackSummary,
	// Loaded with the editor route, so the collection page carries neither the editor nor MathLive.
	editor: lazyEditor(() => import("./StackEditor.vue")),
	emptyDraft: emptyStackDraft,
	toDraft: stackDraftFromQuestion,
	toContent: stackContentFromDraft,
	inputSchema: stackQuestionInputSchema,
	unavailableMessage: "The answer checker is unavailable, so the teacher answer could not be checked and the question was not saved. Try again in a moment.",
	answer: StackAnswer,
	emptyAnswer: () => ({ type: "stack", latex: "" }),
	feedback: StackFeedback,
	results: StackResults,
});
