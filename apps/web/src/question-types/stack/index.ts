import {
	type StackAnswer,
	type StackQuestion,
	stackQuestionInputSchema,
	type StackStudentQuestion,
} from "@engageed/shared";
import CheckedMathsAnswer from "../checked-maths/CheckedMathsAnswer.vue";
import CheckedMathsFeedback from "../checked-maths/CheckedMathsFeedback.vue";
import CheckedMathsResults from "../checked-maths/CheckedMathsResults.vue";
import { defineQuestionType, lazyEditor } from "../types";
import { emptyStackDraft, stackContentFromDraft, type StackDraft, stackDraftFromQuestion } from "./draft";
import StackSummary from "./StackSummary.vue";

/**
 * STACK (ADR-013): the student types maths, which the checker compares with
 * the teacher answer by the chosen answer test. Its student answer, feedback
 * and results are the ones it shares with the maths expression type; the
 * student never sees the answer test.
 */
export const stack = defineQuestionType<StackQuestion, StackDraft, StackStudentQuestion, StackAnswer>({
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
	answer: CheckedMathsAnswer,
	emptyAnswer: () => ({ type: "stack", latex: "" }),
	feedback: CheckedMathsFeedback,
	results: CheckedMathsResults,
});
