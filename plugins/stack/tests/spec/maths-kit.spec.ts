import { feedbackBaseShape, resultsBaseShape } from "@engageed/plugin-sdk";
import { groupedFeedbackShape, groupedResultsShape, mathsLatexSchema, maxGroupsSchema } from "@engageed/plugin-sdk/maths";
import { describe, expect, it } from "vitest";
import {
	stackAnswerSchema,
	stackContentInputSchema,
	stackContentSchema,
	stackFeedbackSchema,
	stackResultsSchema,
} from "../../src/schemas.js";

/*
 * The STACK plugin builds on the plugin SDK's maths kit and the fields
 * core owns (ADR-015), as the very values the SDK exports, never copies of
 * them, so a change to the kit reaches every maths type at once.
 */
describe("the STACK plugin's schemas take the maths kit from the SDK", () => {
	it("give the answer the kit's LaTeX schema", () => {
		expect(stackAnswerSchema.shape.latex).toBe(mathsLatexSchema);
	});

	it("give the stored and sent content the kit's group limit", () => {
		expect(stackContentSchema.shape.maxGroups.unwrap()).toBe(maxGroupsSchema);
		expect(stackContentInputSchema.shape.maxGroups.unwrap()).toBe(maxGroupsSchema);
	});

	it("give the results the kit's grouped fields beside core's", () => {
		for (const [name, field] of Object.entries({ ...resultsBaseShape, ...groupedResultsShape })) {
			expect(stackResultsSchema.shape[name as keyof typeof stackResultsSchema.shape]).toBe(field);
		}
	});

	it("give the feedback the kit's grouped fields beside core's", () => {
		for (const [name, field] of Object.entries({ ...feedbackBaseShape, ...groupedFeedbackShape })) {
			expect(stackFeedbackSchema.shape[name as keyof typeof stackFeedbackSchema.shape]).toBe(field);
		}
	});
});
