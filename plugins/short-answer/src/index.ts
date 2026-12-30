import { defineQuestionPlugin, type PluginManifest } from "@engageed/plugin-sdk";
import { feedbackForShortAnswer, summariseShortAnswer } from "./grouping.js";
import {
	SHORT_ANSWER_TYPE,
	type ShortAnswerAnswer,
	type ShortAnswerContent,
	type ShortAnswerContentInput,
	type ShortAnswerFeedback,
	type ShortAnswerResults,
	type ShortAnswerStudentContent,
	shortAnswerAnswerSchema,
	shortAnswerContentInputSchema,
	shortAnswerContentSchema,
	shortAnswerFeedbackSchema,
	shortAnswerResultsSchema,
	shortAnswerStudentContentSchema,
} from "./schemas.js";

export * from "./grouping.js";
export * from "./normalise.js";
export * from "./schemas.js";

/** The short answer plugin's types, each without the `type` and the fields core adds beside it. */
export interface ShortAnswerTypes {
	Content: ShortAnswerContent;
	ContentInput: ShortAnswerContentInput;
	StudentContent: ShortAnswerStudentContent;
	Answer: Omit<ShortAnswerAnswer, "type">;
	Results: Pick<ShortAnswerResults, "groups" | "otherCount">;
	Feedback: Pick<ShortAnswerFeedback, "acceptedAnswers">;
}

export const shortAnswerManifest: PluginManifest = {
	id: SHORT_ANSWER_TYPE,
	name: "Short answer",
	version: "1.0.0",
	requires: "^1.0.0",
	publisher: "EngageEd",
	licence: "AGPL-3.0-or-later",
	homepage: "https://github.com/m-messer/EngageEd",
	maturity: "stable",
};

/**
 * Short answer (ADR-015): the shared part wraps the plugin's own schemas,
 * summariser and feedbacker, leaving out the `type` and the fields core adds
 * beside each. It has no checker, so the summariser groups the answers itself.
 */
export const shortAnswerPlugin = defineQuestionPlugin<ShortAnswerTypes>({
	manifest: shortAnswerManifest,
	type: SHORT_ANSWER_TYPE,
	shared: {
		schemas: {
			content: shortAnswerContentSchema,
			contentInput: shortAnswerContentInputSchema,
			studentContent: shortAnswerStudentContentSchema,
			answer: shortAnswerAnswerSchema.omit({ type: true }).strict(),
			results: shortAnswerResultsSchema.omit({ type: true, sessionId: true, questionId: true, version: true, responseCount: true }),
			feedback: shortAnswerFeedbackSchema.omit({ type: true, verdict: true, explanation: true }),
		},
		contentVersion: 1,
		summarise(content, entries) {
			return summariseShortAnswer(content, entries);
		},
		feedbackFor(content, answer) {
			const { verdict, acceptedAnswers } = feedbackForShortAnswer(content, answer);
			return { verdict, feedback: { acceptedAnswers } };
		},
	},
});
