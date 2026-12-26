import { describe, expect, it } from "vitest";
import { createQuestionRegistry } from "../../src/index.js";
import { SHORT_TYPE, shortPlugin } from "../../src/testing.js";

const question = { type: SHORT_TYPE, content: { answers: ["Paris"] } };

describe("summarise (R5)", () => {
	it("gives the type, the number of answers and the plugin's tally", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		const lookup = registry.summarise(
			question,
			[
				{ answer: { type: SHORT_TYPE, text: "Paris" }, evaluation: null },
				{ answer: { type: SHORT_TYPE, text: "paris" }, evaluation: null },
				{ answer: { type: SHORT_TYPE, text: "Lyon" }, evaluation: null },
			],
			[],
		);

		expect(lookup).toEqual({
			status: "ok",
			value: {
				type: SHORT_TYPE,
				responseCount: 3,
				answers: [
					{ text: "Paris", count: 2 },
					{ text: "Lyon", count: 1 },
				],
			},
		});
	});

	it("leaves answers of another type out of both the tally and the count", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		const lookup = registry.summarise(
			question,
			[
				{ answer: { type: "io.github.m-messer.engageed.mcq", optionIds: ["8a7f3e2c-1b4d-4c5e-9f6a-0b1c2d3e4f5a"] }, evaluation: null },
				{ answer: { type: SHORT_TYPE, text: "Paris" }, evaluation: null },
				{ answer: { type: "hologram", text: "Paris" }, evaluation: null },
			],
			[],
		);

		expect(lookup).toEqual({
			status: "ok",
			value: { type: SHORT_TYPE, responseCount: 1, answers: [{ text: "Paris", count: 1 }] },
		});
	});

	it("gives a count of zero and an empty tally when there are no answers", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.summarise(question, [], [])).toEqual({
			status: "ok",
			value: { type: SHORT_TYPE, responseCount: 0, answers: [] },
		});
	});

	it("gives unavailable for a question of a type no plugin has", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		const lookup = registry.summarise(
			{ type: "hologram", content: {} },
			[{ answer: { type: "hologram", text: "Paris" }, evaluation: null }],
			[],
		);

		expect(lookup).toEqual({ status: "unavailable" });
	});
});

describe("feedbackFor (R5)", () => {
	it("gives the type, the verdict and the plugin's feedback for a correct answer", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.feedbackFor(question, { type: SHORT_TYPE, text: "paris" }, null, [])).toEqual({
			status: "ok",
			value: { type: SHORT_TYPE, verdict: "correct", acceptedAnswers: ["Paris"] },
		});
	});

	it("gives the plugin's verdict for an incorrect answer", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.feedbackFor(question, { type: SHORT_TYPE, text: "Lyon" }, null, [])).toEqual({
			status: "ok",
			value: { type: SHORT_TYPE, verdict: "incorrect", acceptedAnswers: ["Paris"] },
		});
	});

	it("gives the plugin's verdict for no answer", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		expect(registry.feedbackFor(question, null, null, [])).toEqual({
			status: "ok",
			value: { type: SHORT_TYPE, verdict: "unanswered", acceptedAnswers: ["Paris"] },
		});
	});

	it("counts an answer of another type as no answer", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		const lookup = registry.feedbackFor(question, { type: "hologram", text: "Paris" }, null, []);

		expect(lookup).toEqual({
			status: "ok",
			value: { type: SHORT_TYPE, verdict: "unanswered", acceptedAnswers: ["Paris"] },
		});
	});

	it("gives unavailable for a question of a type no plugin has", () => {
		const registry = createQuestionRegistry([shortPlugin]);

		const lookup = registry.feedbackFor({ type: "hologram", content: {} }, { type: "hologram", text: "Paris" }, null, []);

		expect(lookup).toEqual({ status: "unavailable" });
	});
});
