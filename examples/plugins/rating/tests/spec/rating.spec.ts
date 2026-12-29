import { AnswerError } from "@engageed/plugin-sdk";
import { createServerRegistry } from "@engageed/plugin-sdk/server";
import { describe, expect, it } from "vitest";
import { ratingServerPlugin } from "../support/plugin.js";
import { content, RATING_TYPE, resultsOf } from "../support/fixtures.js";

/*
 * F15, slice build: the sample type. A student picks a whole number on a
 * scale whose ends and their labels the instructor sets. No number is right.
 */

const registry = createServerRegistry([ratingServerPlugin]);

const question = { type: RATING_TYPE, content };

/** Stored answers of these ratings, which no checker judges. */
function entriesOf(...values: number[]) {
	return values.map((value) => ({ answer: { type: RATING_TYPE, value }, evaluation: null }));
}

/** The messages a scale is refused with. The scale it was changed from is accepted, so the change is the reason. */
function refusalOf(changes: Record<string, unknown>): string[] {
	expect(registry.parseContentInput(RATING_TYPE, content)).toEqual({ status: "ok", value: content });
	const lookup = registry.parseContentInput(RATING_TYPE, { ...content, ...changes });
	expect(lookup.status).toBe("invalid");
	return lookup.status === "invalid" ? lookup.issues : [];
}

describe("a rating question's scale", () => {
	it("runs between two whole numbers from 0 to 10, the lowest first", () => {
		for (const scale of [{ minimum: 0, maximum: 10 }, { minimum: 4, maximum: 5 }]) {
			expect(registry.parseContentInput(RATING_TYPE, { ...content, ...scale }).status).toBe("ok");
		}
	});

	it.each([
		{ why: "its ends are the same", changes: { minimum: 5, maximum: 5 } },
		{ why: "its ends are the wrong way round", changes: { minimum: 5, maximum: 1 } },
		{ why: "it starts below 0", changes: { minimum: -1 } },
		{ why: "it ends above 10", changes: { maximum: 11 } },
		{ why: "an end is not a whole number", changes: { maximum: 4.5 } },
		{ why: "an end is missing", changes: { minimum: undefined } },
		{ why: "an end is not a number", changes: { maximum: "5" } },
	])("is refused in a sentence when $why", ({ changes }) => {
		const [message] = refusalOf(changes);

		// A sentence of the plugin's own, not zod's, since the instructor reads it.
		expect(message.endsWith("."), message).toBe(true);
	});

	it("may have no labels, and has them trimmed and at most 60 characters long", () => {
		const labelled = registry.parseContentInput(RATING_TYPE, { ...content, minimumLabel: "", maximumLabel: `  ${"a".repeat(60)} ` });

		expect(labelled).toEqual({ status: "ok", value: { ...content, minimumLabel: "", maximumLabel: "a".repeat(60) } });
		expect(refusalOf({ maximumLabel: "a".repeat(61) })).not.toEqual([]);
	});

	it("is stored and shown to students as the instructor sent it", () => {
		const stored = ratingServerPlugin.server.toStoredContent(content, undefined);

		expect(stored).toEqual(content);
		expect(registry.readContent(RATING_TYPE, 1, stored)).toEqual({ status: "ok", value: content });
		expect(ratingServerPlugin.shared.schemas.studentContent.parse(ratingServerPlugin.server.toStudentContent(stored))).toEqual(content);
	});
});

describe("a rating", () => {
	it("is one whole number and nothing else", () => {
		expect(registry.parseAnswer({ type: RATING_TYPE, value: 3 })).toEqual({ status: "ok", value: { type: RATING_TYPE, value: 3 } });
		for (const answer of [{}, { value: 2.5 }, { value: "3" }, { value: null }, { value: 3, note: "Often" }]) {
			expect(registry.parseAnswer({ type: RATING_TYPE, ...answer }).status, JSON.stringify(answer)).toBe("invalid");
		}
	});

	it("is on the question's scale, its ends included", () => {
		for (const value of [1, 5]) {
			expect(() => ratingServerPlugin.server.validateAnswer(content, { value })).not.toThrow();
		}
		for (const value of [0, 6]) {
			expect(() => ratingServerPlugin.server.validateAnswer(content, { value })).toThrow(AnswerError);
		}
	});
});

describe("the ratings' results", () => {
	it("count each value on the scale, those nobody chose included, and give the mean", () => {
		const lookup = registry.summarise(question, entriesOf(5, 2, 2, 4), []);

		const { sessionId: _sessionId, questionId: _questionId, version: _version, ...expected } = resultsOf([0, 2, 0, 1, 1], 3.25);
		expect(lookup).toEqual({ status: "ok", value: expected });
	});

	it("have no mean before anyone answers", () => {
		expect(registry.summarise(question, [], [])).toEqual({
			status: "ok",
			value: expect.objectContaining({ responseCount: 0, mean: null, values: [1, 2, 3, 4, 5].map((value) => ({ value, count: 0 })) }),
		});
	});

	it("leave a rating off the scale out of the counts and the mean", () => {
		expect(registry.summarise(question, entriesOf(2, 9), [])).toEqual({
			status: "ok",
			value: expect.objectContaining({ mean: 2, values: [0, 1, 0, 0, 0].map((count, index) => ({ value: index + 1, count })) }),
		});
	});

	it("parse with the plugin's own schema, with a mean and without", () => {
		const schema = ratingServerPlugin.shared.schemas.results;
		for (const entries of [entriesOf(1, 2), []]) {
			const results = ratingServerPlugin.shared.summarise(content, entries, []);
			expect(schema.parse(results)).toEqual(results);
		}
	});
});

describe("a rating's feedback", () => {
	it("is never right or wrong, only given or not", () => {
		expect(registry.feedbackFor(question, { type: RATING_TYPE, value: 1 }, null, [])).toEqual({
			status: "ok",
			value: { type: RATING_TYPE, verdict: "ungraded" },
		});
		expect(registry.feedbackFor(question, null, null, [])).toEqual({ status: "ok", value: { type: RATING_TYPE, verdict: "unanswered" } });
	});

	it("parses with the plugin's own schema", () => {
		const { feedback } = ratingServerPlugin.shared.feedbackFor(content, { value: 1 }, null, []);

		expect(ratingServerPlugin.shared.schemas.feedback.parse(feedback)).toEqual({});
	});
});
