import {
	type MathsExpressionAnswer as MathsExpressionAnswerValue,
	type MathsExpressionQuestion,
	mathsExpressionQuestionInputSchema,
	type MathsExpressionStudentQuestion,
} from "@engageed/shared";
import CheckedMathsAnswer from "../checked-maths/CheckedMathsAnswer.vue";
import CheckedMathsResults from "../checked-maths/CheckedMathsResults.vue";
import { defineQuestionType, lazyEditor } from "../types";
import {
	emptyMathsExpressionDraft,
	mathsExpressionContentFromDraft,
	type MathsExpressionDraft,
	mathsExpressionDraftFromQuestion,
} from "./draft";
import MathsExpressionFeedback from "./MathsExpressionFeedback.vue";
import MathsExpressionSummary from "./MathsExpressionSummary.vue";

/** Maths expression (ADR-013): the student types maths, which the checker compares with 1–5 accepted answers. */
export const mathsExpression = defineQuestionType<MathsExpressionQuestion, MathsExpressionDraft, MathsExpressionStudentQuestion, MathsExpressionAnswerValue>({
	type: "mathsExpression",
	label: "Maths expression",
	noun: "maths expression question",
	summary: MathsExpressionSummary,
	// Loaded with the editor route, so the collection page carries neither the editor nor MathLive.
	editor: lazyEditor(() => import("./MathsExpressionEditor.vue")),
	emptyDraft: emptyMathsExpressionDraft,
	toDraft: mathsExpressionDraftFromQuestion,
	toContent: mathsExpressionContentFromDraft,
	inputSchema: mathsExpressionQuestionInputSchema,
	unavailableMessage: "The answer checker is unavailable, so the accepted answers could not be checked and the question was not saved. Try again in a moment.",
	answer: CheckedMathsAnswer,
	emptyAnswer: () => ({ type: "mathsExpression", latex: "" }),
	feedback: MathsExpressionFeedback,
	results: CheckedMathsResults,
});
