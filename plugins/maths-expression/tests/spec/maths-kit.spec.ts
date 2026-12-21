import { feedbackBaseShape, resultsBaseShape } from "@engageed/plugin-sdk";
import { groupedFeedbackShape, groupedResultsShape, mathsLatexSchema, maxGroupsSchema } from "@engageed/plugin-sdk/maths";
import { describe, expect, it } from "vitest";
import {
	mathsExpressionAnswerSchema,
	mathsExpressionContentInputSchema,
	mathsExpressionContentSchema,
	mathsExpressionFeedbackSchema,
	mathsExpressionResultsSchema,
} from "../../src/schemas.js";

/*
 * The maths expression plugin builds on the plugin SDK's maths kit and the fields
 * core owns (ADR-015), as the very values the SDK exports, never copies of
 * them, so a change to the kit reaches every maths type at once.
 */
describe("the maths expression plugin's schemas take the maths kit from the SDK", () => {
	it("give the answer the kit's LaTeX schema", () => {
		expect(mathsExpressionAnswerSchema.shape.latex).toBe(mathsLatexSchema);
	});

	it("give the stored and sent content the kit's group limit", () => {
		expect(mathsExpressionContentSchema.shape.maxGroups.unwrap()).toBe(maxGroupsSchema);
		expect(mathsExpressionContentInputSchema.shape.maxGroups.unwrap()).toBe(maxGroupsSchema);
	});

	it("give the results the kit's grouped fields beside core's", () => {
		for (const [name, field] of Object.entries({ ...resultsBaseShape, ...groupedResultsShape })) {
			expect(mathsExpressionResultsSchema.shape[name as keyof typeof mathsExpressionResultsSchema.shape]).toBe(field);
		}
	});

	it("give the feedback the kit's grouped fields beside core's", () => {
		for (const [name, field] of Object.entries({ ...feedbackBaseShape, ...groupedFeedbackShape })) {
			expect(mathsExpressionFeedbackSchema.shape[name as keyof typeof mathsExpressionFeedbackSchema.shape]).toBe(field);
		}
	});
});
