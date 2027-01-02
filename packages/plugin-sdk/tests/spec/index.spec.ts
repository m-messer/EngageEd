import * as shared from "@engageed/shared";
import { describe, expect, expectTypeOf, it } from "vitest";
import * as sdk from "../../src/index.js";

// A plugin imports only the SDK (ADR-015), so the shared helpers it builds its
// schemas from come through the SDK's main entry, as the same values core uses.
describe("the main entry's shared helpers", () => {
	it("re-exports the fields core owns on every question, result and feedback", () => {
		expect(sdk.questionBaseShape).toBe(shared.questionBaseShape);
		expect(sdk.questionInputBaseShape).toBe(shared.questionInputBaseShape);
		expect(sdk.studentQuestionBaseShape).toBe(shared.studentQuestionBaseShape);
		expect(sdk.resultsBaseShape).toBe(shared.resultsBaseShape);
		expect(sdk.feedbackBaseShape).toBe(shared.feedbackBaseShape);
		expect(sdk.feedbackVerdictSchema).toBe(shared.feedbackVerdictSchema);
	});

	it("re-exports the text helpers", () => {
		expect(sdk.multilineText).toBe(shared.multilineText);
		expect(sdk.optionalMultilineText).toBe(shared.optionalMultilineText);
		expect(sdk.hasControlCharacters).toBe(shared.hasControlCharacters);
		expect(sdk.hasBidiControls).toBe(shared.hasBidiControls);
		expect(sdk.hasVisibleCharacter).toBe(shared.hasVisibleCharacter);
	});

	it("re-exports the text normaliser core groups audience questions by (F18)", () => {
		expect(sdk.normaliseText).toBe(shared.normaliseText);
		expect(sdk.collapseWhitespace).toBe(shared.collapseWhitespace);
	});

	it("re-exports the id schema a plugin's input schemas name options and parts by", () => {
		expect(sdk.idInputSchema).toBe(shared.idInputSchema);
	});

	it("re-exports the limits a plugin's schemas share with core", () => {
		expect(sdk.MAX_ANSWER_GROUPS).toBe(shared.MAX_ANSWER_GROUPS);
		expect(sdk.PREVIEW_LATEX_MAX_LENGTH).toBe(shared.PREVIEW_LATEX_MAX_LENGTH);
	});

	it("re-exports the evaluation and feedback types unchanged", () => {
		expectTypeOf<sdk.AnswerEvaluation>().toEqualTypeOf<shared.AnswerEvaluation>();
		expectTypeOf<sdk.AnswerGroup>().toEqualTypeOf<shared.AnswerGroup>();
		expectTypeOf<sdk.ResponseEntry<string>>().toEqualTypeOf<shared.ResponseEntry<string>>();
		expectTypeOf<sdk.FeedbackVerdict>().toEqualTypeOf<shared.FeedbackVerdict>();
		expectTypeOf<sdk.PreviewAnswerResponse>().toEqualTypeOf<shared.PreviewAnswerResponse>();
	});
});
