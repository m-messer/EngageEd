import { type AnswerGroup, createQuestionRegistry } from "@engageed/plugin-sdk";
import { describe, expect, it } from "vitest";
import { QA_TYPE, sharedPlugin } from "../support/plugin.js";

/*
 * F18 "Q&A", api-slot slice: a Q&A slot takes no answers, so its results are
 * an empty tally: the summariser gives {}, and through the registry, as core
 * calls it, the results are only the type and a response count of 0. The
 * audience questions asked in the slot are core's rows, not results.
 */

const GROUP: AnswerGroup = {
	id: "9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
	position: 0,
	canonical: "Berlin",
	correct: true,
};

describe("the Q&A slot's summariser", () => {
	it("gives an empty object with no answers", async () => {
		const { shared } = await sharedPlugin();

		expect(shared.summarise({}, [], [])).toEqual({});
	});

	it("gives an empty object whatever answer groups it is given", async () => {
		const { shared } = await sharedPlugin();

		expect(shared.summarise({}, [], [GROUP])).toEqual({});
	});
});

describe("the Q&A slot's results through the registry", () => {
	it("are the type and a response count of 0", async () => {
		const registry = createQuestionRegistry([await sharedPlugin()]);

		expect(registry.summarise({ type: QA_TYPE, content: {} }, [], [])).toEqual({
			status: "ok",
			value: { type: QA_TYPE, responseCount: 0 },
		});
	});

	it("leave out an answer of another type, from the tally and the count", async () => {
		const registry = createQuestionRegistry([await sharedPlugin()]);
		const stray = { answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [] }, evaluation: null } as never;

		expect(registry.summarise({ type: QA_TYPE, content: {} }, [stray], [])).toEqual({
			status: "ok",
			value: { type: QA_TYPE, responseCount: 0 },
		});
	});
});
