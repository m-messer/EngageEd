/**
 * The shared contract's types for the question types whose maths a checker
 * checks and whose results are answer groups (ADR-013). Their student
 * answer, feedback and results components differ only in the type, so they
 * share the components in this folder.
 */

import type {
	MathsExpressionAnswer,
	MathsExpressionFeedback,
	MathsExpressionQuestion,
	MathsExpressionResults,
	MathsExpressionStudentQuestion,
	StackAnswer,
	StackFeedback,
	StackQuestion,
	StackResults,
	StackStudentQuestion,
} from "@engageed/shared";

export type CheckedMathsQuestion = MathsExpressionQuestion | StackQuestion;
export type CheckedMathsStudentQuestion = MathsExpressionStudentQuestion | StackStudentQuestion;
export type CheckedMathsAnswer = MathsExpressionAnswer | StackAnswer;
export type CheckedMathsFeedback = MathsExpressionFeedback | StackFeedback;
export type CheckedMathsResults = MathsExpressionResults | StackResults;
