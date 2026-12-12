import { defineQuestionPlugin, type PluginManifest } from "@engageed/plugin-sdk";
import {
	feedbackForMathsExpression,
	type MathsExpressionAnswer,
	type MathsExpressionContent,
	type MathsExpressionContentInput,
	type MathsExpressionFeedback,
	type MathsExpressionResults,
	type MathsExpressionStudentContent,
	mathsExpressionAnswerSchema,
	mathsExpressionContentInputSchema,
	mathsExpressionContentSchema,
	mathsExpressionFeedbackSchema,
	mathsExpressionResultsSchema,
	mathsExpressionStudentContentSchema,
	summariseMathsExpression,
} from "./schemas.js";

export * from "./schemas.js";

/** The maths expression plugin's types, each without the `type` and the fields core adds beside it. */
export interface MathsExpressionTypes {
	Content: MathsExpressionContent;
	ContentInput: MathsExpressionContentInput;
	StudentContent: MathsExpressionStudentContent;
	Answer: Omit<MathsExpressionAnswer, "type">;
	Results: Pick<MathsExpressionResults, "groups" | "otherCount" | "checkingCount" | "uncheckedCount">;
	Feedback: Pick<MathsExpressionFeedback, "acceptedAnswers" | "checkFailed">;
}

export const mathsExpressionManifest: PluginManifest = {
	id: "io.github.m-messer.engageed.maths-expression",
	name: "Maths expression",
	version: "1.0.0",
	requires: "^1.0.0",
	publisher: "EngageEd",
	licence: "AGPL-3.0-or-later",
	homepage: "https://github.com/m-messer/EngageEd",
	maturity: "stable",
};

/**
 * The maths expression type (ADR-013, ADR-015): the shared part wraps the
 * schemas, the summariser and the feedbacker that live in `schemas.ts`,
 * leaving out the `type` and the fields core adds beside each.
 */
export const mathsExpressionPlugin = defineQuestionPlugin<MathsExpressionTypes>({
	manifest: mathsExpressionManifest,
	// The first-party type, which is not the plugin's id (ADR-015).
	type: "mathsExpression",
	shared: {
		schemas: {
			content: mathsExpressionContentSchema,
			contentInput: mathsExpressionContentInputSchema,
			studentContent: mathsExpressionStudentContentSchema,
			answer: mathsExpressionAnswerSchema.omit({ type: true }).strict(),
			results: mathsExpressionResultsSchema.omit({
				type: true,
				sessionId: true,
				questionId: true,
				version: true,
				responseCount: true,
			}),
			feedback: mathsExpressionFeedbackSchema.omit({ type: true, verdict: true, explanation: true }),
		},
		contentVersion: 1,
		summarise(content, entries, groups) {
			const { type: _type, ...results } = summariseMathsExpression(
				content,
				entries.map((entry) => ({ answer: { type: "mathsExpression" as const, ...entry.answer }, evaluation: entry.evaluation })),
				groups,
			);
			return results;
		},
		feedbackFor(content, answer, evaluation, groups) {
			const { type: _type, verdict, ...feedback } = feedbackForMathsExpression(
				content,
				answer === null ? null : { type: "mathsExpression", ...answer },
				evaluation,
				groups,
			);
			return { verdict, feedback };
		},
	},
});
