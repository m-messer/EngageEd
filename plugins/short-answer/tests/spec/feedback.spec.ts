import { describe, expect, it } from "vitest";
import { SHORT_ANSWER_TYPE, shortAnswerFeedbackSchema, type ShortAnswerContent } from "../../src/schemas.js";
import { sharedExport } from "../support/plugin.js";

/*
 * F16 (AC5, AC6): the pure feedbacker. A student with no answer is
 * unanswered, an answer to a poll is ungraded, and otherwise the answer is
 * correct when it matches an accepted answer under the question's options.
 * The feedback holds the accepted answers as stored, in order.
 */

type Answer = { type: typeof SHORT_ANSWER_TYPE; text: string };
type Feedbacker = (content: ShortAnswerContent, answer: Answer | null) => { type: string; verdict: string; acceptedAnswers: string[] };

const feedbackFor: Feedbacker = (content, answer) => sharedExport<Feedbacker>("feedbackForShortAnswer")(content, answer);

const answer = (text: string): Answer => ({ type: SHORT_ANSWER_TYPE, text });

const content = (overrides: Partial<ShortAnswerContent> = {}): ShortAnswerContent => ({
	acceptedAnswers: ["Paris", "Lutetia"],
	caseSensitive: false,
	ignoreAccents: false,
	maxGroups: 10,
	...overrides,
});

describe("feedbackForShortAnswer: the verdict", () => {
	it("is unanswered when the student sent nothing", () => {
		expect(feedbackFor(content(), null).verdict).toBe("unanswered");
	});

	it("is unanswered, not ungraded, for a poll nobody answered", () => {
		expect(feedbackFor(content({ acceptedAnswers: [] }), null).verdict).toBe("unanswered");
	});

	it("is ungraded for any answer to a poll, as nothing is accepted", () => {
		expect(feedbackFor(content({ acceptedAnswers: [] }), answer("anything")).verdict).toBe("ungraded");
	});

	it("is correct for an answer that matches any accepted answer", () => {
		expect(feedbackFor(content(), answer("Paris")).verdict).toBe("correct");
		expect(feedbackFor(content(), answer("lutetia")).verdict).toBe("correct");
	});

	it("is incorrect for an answer that matches none", () => {
		expect(feedbackFor(content(), answer("Lyon")).verdict).toBe("incorrect");
	});

	it("ignores case, spacing and final marks as the matching does", () => {
		expect(feedbackFor(content(), answer("  PARIS!?. ")).verdict).toBe("correct");
		expect(feedbackFor(content({ acceptedAnswers: ["carbon dioxide"] }), answer("Carbon   Dioxide.")).verdict).toBe("correct");
	});

	it("is incorrect for another case when case matters", () => {
		expect(feedbackFor(content({ caseSensitive: true }), answer("paris")).verdict).toBe("incorrect");
		expect(feedbackFor(content({ caseSensitive: true }), answer("Paris")).verdict).toBe("correct");
	});

	it("tells accents apart unless the question ignores them", () => {
		const accented = content({ acceptedAnswers: ["résumé"] });

		expect(feedbackFor(accented, answer("resume")).verdict).toBe("incorrect");
		expect(feedbackFor({ ...accented, ignoreAccents: true }, answer("resume")).verdict).toBe("correct");
	});
});

describe("feedbackForShortAnswer: the feedback", () => {
	it("holds the accepted answers as stored, in the instructor's order", () => {
		const result = feedbackFor(content({ acceptedAnswers: ["Lutetia", "paris", "Paname"] }), answer("Lyon"));

		expect(result.acceptedAnswers).toEqual(["Lutetia", "paris", "Paname"]);
		expect(result.type).toBe(SHORT_ANSWER_TYPE);
	});

	it("holds the accepted answers whatever the verdict, and none for a poll", () => {
		expect(feedbackFor(content(), null).acceptedAnswers).toEqual(["Paris", "Lutetia"]);
		expect(feedbackFor(content(), answer("Paris")).acceptedAnswers).toEqual(["Paris", "Lutetia"]);
		expect(feedbackFor(content({ acceptedAnswers: [] }), answer("x")).acceptedAnswers).toEqual([]);
	});

	it("parses with the plugin's feedback schema, beside the explanation core adds", () => {
		const result = feedbackFor(content(), answer("Lyon"));

		const parsed = shortAnswerFeedbackSchema.safeParse({ ...result, explanation: "" });
		expect(parsed.success).toBe(true);
	});
});
