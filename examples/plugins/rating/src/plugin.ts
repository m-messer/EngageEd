import { defineQuestionPlugin } from "@engageed/plugin-sdk";
import { z } from "zod";

/** The plugin's id, which is also its question type (ADR-015). */
export const RATING_TYPE = "org.example.rating";

function notImplemented(): never {
	throw new Error("The rating plugin is not implemented yet.");
}

const notImplementedSchema = z.custom<unknown>(notImplemented);

/** A student rates something on a scale of whole numbers. No rating is the right one. */
export const ratingPlugin = defineQuestionPlugin({
	manifest: {
		id: RATING_TYPE,
		name: "Rating",
		version: "1.0.0",
		requires: "^1.0.0",
		publisher: "Example",
		licence: "AGPL-3.0-or-later",
		maturity: "alpha",
	},
	type: RATING_TYPE,
	shared: {
		schemas: {
			content: notImplementedSchema,
			contentInput: notImplementedSchema,
			studentContent: notImplementedSchema,
			answer: notImplementedSchema,
			results: notImplementedSchema,
			feedback: notImplementedSchema,
		},
		contentVersion: 1,
		summarise: notImplemented,
		feedbackFor: notImplemented,
	},
});
