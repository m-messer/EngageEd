import { defineQuestionPlugin, type PluginManifest } from "@engageed/plugin-sdk";
import {
	MCQ_TYPE,
	feedbackForMcq,
	type McqAnswer,
	type McqContent,
	type McqContentInput,
	mcqAnswerSchema,
	mcqContentInputSchema,
	mcqContentSchema,
	type McqResults,
	mcqResultsSchema,
	type McqStudentContent,
	mcqStudentContentSchema,
	type McqFeedback,
	mcqFeedbackSchema,
	summariseMcq,
} from "./schemas.js";

export * from "./schemas.js";

/** The multiple-choice plugin's types, each without the `type` and the fields core adds beside it. */
export interface McqTypes {
	Content: McqContent;
	ContentInput: McqContentInput;
	StudentContent: McqStudentContent;
	Answer: Omit<McqAnswer, "type">;
	Results: Pick<McqResults, "options">;
	Feedback: Pick<McqFeedback, "correctOptionIds">;
}

export const mcqManifest: PluginManifest = {
	id: MCQ_TYPE,
	name: "Multiple choice",
	version: "1.0.0",
	requires: "^1.0.0",
	publisher: "EngageEd",
	licence: "AGPL-3.0-or-later",
	homepage: "https://github.com/m-messer/EngageEd",
	maturity: "stable",
};

/**
 * Multiple choice (ADR-015): the shared part wraps the plugin's own schemas,
 * summariser and feedbacker, leaving out the `type` and the fields core adds
 * beside each.
 */
export const mcqPlugin = defineQuestionPlugin<McqTypes>({
	manifest: mcqManifest,
	type: MCQ_TYPE,
	shared: {
		schemas: {
			content: mcqContentSchema,
			contentInput: mcqContentInputSchema,
			studentContent: mcqStudentContentSchema,
			answer: mcqAnswerSchema.omit({ type: true }).strict(),
			results: mcqResultsSchema.omit({ type: true, sessionId: true, questionId: true, version: true, responseCount: true }),
			feedback: mcqFeedbackSchema.omit({ type: true, verdict: true, explanation: true }),
		},
		contentVersion: 1,
		summarise(content, entries) {
			const { options } = summariseMcq(
				content,
				entries.map((entry) => ({ answer: { type: MCQ_TYPE, ...entry.answer }, evaluation: entry.evaluation })),
			);
			return { options };
		},
		feedbackFor(content, answer) {
			const { verdict, correctOptionIds } = feedbackForMcq(content, answer === null ? null : { type: MCQ_TYPE, ...answer });
			return { verdict, feedback: { correctOptionIds } };
		},
	},
});
