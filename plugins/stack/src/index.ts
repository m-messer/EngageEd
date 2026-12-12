import { defineQuestionPlugin, type PluginManifest } from "@engageed/plugin-sdk";
import {
	feedbackForStack,
	type StackAnswer,
	type StackContent,
	type StackContentInput,
	type StackFeedback,
	type StackResults,
	type StackStudentContent,
	stackAnswerSchema,
	stackContentInputSchema,
	stackContentSchema,
	stackFeedbackSchema,
	stackResultsSchema,
	stackStudentContentSchema,
	summariseStack,
} from "./schemas.js";

export * from "./schemas.js";

/** The STACK plugin's types, each without the `type` and the fields core adds beside it. */
export interface StackTypes {
	Content: StackContent;
	ContentInput: StackContentInput;
	StudentContent: StackStudentContent;
	Answer: Omit<StackAnswer, "type">;
	Results: Pick<StackResults, "groups" | "otherCount" | "checkingCount" | "uncheckedCount">;
	Feedback: Pick<StackFeedback, "acceptedAnswers" | "checkFailed">;
}

export const stackManifest: PluginManifest = {
	id: "io.github.m-messer.engageed.stack",
	name: "STACK",
	version: "1.0.0",
	requires: "^1.0.0",
	publisher: "EngageEd",
	licence: "AGPL-3.0-or-later",
	homepage: "https://github.com/m-messer/EngageEd",
	maturity: "stable",
};

/**
 * The STACK type (ADR-013, ADR-015): the shared part wraps the schemas, the
 * summariser and the feedbacker that live in `schemas.ts`, leaving out
 * the `type` and the fields core adds beside each.
 */
export const stackPlugin = defineQuestionPlugin<StackTypes>({
	manifest: stackManifest,
	// The first-party type, which is not the plugin's id (ADR-015).
	type: "stack",
	shared: {
		schemas: {
			content: stackContentSchema,
			contentInput: stackContentInputSchema,
			studentContent: stackStudentContentSchema,
			answer: stackAnswerSchema.omit({ type: true }).strict(),
			results: stackResultsSchema.omit({ type: true, sessionId: true, questionId: true, version: true, responseCount: true }),
			feedback: stackFeedbackSchema.omit({ type: true, verdict: true, explanation: true }),
		},
		contentVersion: 1,
		summarise(content, entries, groups) {
			const { type: _type, ...results } = summariseStack(
				content,
				entries.map((entry) => ({ answer: { type: "stack" as const, ...entry.answer }, evaluation: entry.evaluation })),
				groups,
			);
			return results;
		},
		feedbackFor(content, answer, evaluation, groups) {
			const { type: _type, verdict, ...feedback } = feedbackForStack(
				content,
				answer === null ? null : { type: "stack", ...answer },
				evaluation,
				groups,
			);
			return { verdict, feedback };
		},
	},
});
