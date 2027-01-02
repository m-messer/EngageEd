import { describe, expect, it } from "vitest";
import { sharedPlugin } from "../support/plugin.js";

/*
 * F18 "Q&A", api-slot slice: the Q&A slot's own part of each envelope. The
 * prompt and explanation are core's, so its content, the content an
 * instructor sends and the content a student sees are each an empty object,
 * strict. A Q&A slot takes questions, not answers, so its answer schema
 * refuses everything. Its results and feedback are empty objects too.
 */

const NOT_OBJECTS: [string, unknown][] = [
	["null", null],
	["undefined", undefined],
	["a string", "{}"],
	["a number", 0],
	["an array", []],
	["true", true],
];

async function schemas() {
	return (await sharedPlugin()).shared.schemas;
}

describe("the Q&A slot's content schemas", () => {
	it.each(["content", "contentInput", "studentContent"] as const)("%s takes an empty object and gives it back empty", async (name) => {
		const parsed = (await schemas())[name].safeParse({});

		expect(parsed.success).toBe(true);
		expect(parsed.data).toEqual({});
	});

	it.each(["content", "contentInput", "studentContent"] as const)("%s refuses a key it does not list, as it is strict", async (name) => {
		const schema = (await schemas())[name];

		expect(schema.safeParse({ prompt: "Any questions?" }).success).toBe(false);
		expect(schema.safeParse({ acceptedAnswers: [] }).success).toBe(false);
		expect(schema.safeParse({ questions: ["What is a vector?"] }).success).toBe(false);
	});

	it.each(["content", "contentInput", "studentContent"] as const)("%s refuses anything that is not an object", async (name) => {
		const schema = (await schemas())[name];

		for (const [label, value] of NOT_OBJECTS) {
			expect(schema.safeParse(value).success, label).toBe(false);
		}
	});
});

describe("the Q&A slot's answer schema", () => {
	it("refuses every answer, as a Q&A slot takes questions, not answers", async () => {
		const { answer } = await schemas();

		for (const sent of [{}, { text: "Why is the sky blue?" }, { optionIds: [] }, { latex: "x" }, { question: "Why?" }]) {
			expect(answer.safeParse(sent).success, JSON.stringify(sent)).toBe(false);
		}
		for (const [label, value] of NOT_OBJECTS) {
			expect(answer.safeParse(value).success, label).toBe(false);
		}
	});
});

describe("the Q&A slot's results and feedback schemas", () => {
	it.each(["results", "feedback"] as const)("%s takes an empty object", async (name) => {
		const parsed = (await schemas())[name].safeParse({});

		expect(parsed.success).toBe(true);
		expect(parsed.data).toEqual({});
	});

	it.each(["results", "feedback"] as const)("%s refuses a key it does not list", async (name) => {
		const schema = (await schemas())[name];

		expect(schema.safeParse({ questions: [] }).success).toBe(false);
		expect(schema.safeParse({ acceptedAnswers: [] }).success).toBe(false);
	});
});
