import { defineQuestionPlugin, type PluginManifest } from "@engageed/plugin-sdk";
import { type QaContent, QA_TYPE, qaAnswerSchema, qaContentSchema, qaFeedbackSchema, qaResultsSchema } from "./schemas.js";

export * from "./schemas.js";

/** The Q&A plugin's types: empty content, results and feedback, and no answer at all. */
export interface QaTypes {
	Content: QaContent;
	ContentInput: QaContent;
	StudentContent: QaContent;
	Answer: never;
	Results: QaContent;
	Feedback: QaContent;
}

export const qaManifest: PluginManifest = {
	id: QA_TYPE,
	name: "Q&A",
	version: "1.0.0",
	// 1.1.0 is the first contract with audienceQuestions.
	requires: "^1.1.0",
	publisher: "EngageEd",
	licence: "AGPL-3.0-or-later",
	homepage: "https://github.com/m-messer/EngageEd",
	maturity: "stable",
};

/**
 * The Q&A slot (F18): it sets audienceQuestions, so while a slot is on screen
 * students ask the instructor questions instead of answering it, and core
 * shows its own Q&A panel and list in place of the question (F18b).
 * It has no answers to tally and no right answer to reveal, so its results
 * are empty and every student's verdict is ungraded.
 */
export const qaPlugin = defineQuestionPlugin<QaTypes>({
	manifest: qaManifest,
	type: QA_TYPE,
	shared: {
		schemas: {
			content: qaContentSchema,
			contentInput: qaContentSchema,
			studentContent: qaContentSchema,
			answer: qaAnswerSchema,
			results: qaResultsSchema,
			feedback: qaFeedbackSchema,
		},
		contentVersion: 1,
		summarise() {
			return {};
		},
		feedbackFor() {
			return { verdict: "ungraded", feedback: {} };
		},
		audienceQuestions: true,
	},
});
