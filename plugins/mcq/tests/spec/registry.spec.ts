import { createQuestionRegistry } from "@engageed/plugin-sdk";
import { describe, expect, it } from "vitest";
import { feedbackForMcq, type McqContent, summariseMcq } from "../../src/schemas.js";
import { sharedPlugin } from "../support/plugin.js";

/*
 * F14, slice first-party (F3): through a registry built from the mcq
 * plugin alone, reading content, summarising and feedback agree with
 * today's code in @engageed/shared, on the fixtures the shared specs use.
 */

const FIRST = "6f1c8d3a-1b2c-4d5e-8f90-1234567890ab";
const SECOND = "0d4f6a2b-3c5d-4e6f-9a0b-1c2d3e4f5a6b";
const THIRD = "7a2d9e4b-2c3d-4e6f-9a01-234567890abc";
const UNKNOWN = "9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

type Entry = { answer: { type: string; optionIds?: string[] }; evaluation: null };

/** The tally the plugin must give: the summariser over the question's own answers, with their count. */
function summariseResponses(subject: { content: McqContent }, entries: readonly Entry[], _groups: readonly unknown[]) {
	const own = entries.filter((entry) => entry.answer.type === "io.github.m-messer.engageed.mcq") as unknown as Parameters<typeof summariseMcq>[1];
	return { ...summariseMcq(subject.content, own), responseCount: own.length };
}

/** The feedback the plugin must give: the feedbacker over the answer when it is the question's own. */
function feedbackFor(subject: { content: McqContent }, given: Parameters<typeof feedbackForMcq>[1]) {
	return feedbackForMcq(subject.content, given);
}

const selectAll: McqContent = {
	allowMultiple: true,
	options: [
		{ id: FIRST, text: "A", correct: true },
		{ id: SECOND, text: "B", correct: false },
		{ id: THIRD, text: "C", correct: true },
	],
};
const single: McqContent = { allowMultiple: false, options: selectAll.options.slice(0, 2) };
const poll: McqContent = { allowMultiple: false, options: selectAll.options.map((option) => ({ ...option, correct: false })) };

const question = (content: McqContent) => ({ type: "io.github.m-messer.engageed.mcq" as const, content });
const answer = (...optionIds: string[]) => ({ type: "io.github.m-messer.engageed.mcq" as const, optionIds });

function registry() {
	return createQuestionRegistry([sharedPlugin()]);
}

describe("the mcq plugin reads content like the shared schema (F3)", () => {
	it("reads stored content at version 1 as the stored schema does", () => {
		const lookup = registry().readContent("io.github.m-messer.engageed.mcq", 1, selectAll);

		expect(lookup).toEqual({ status: "ok", value: selectAll });
	});

	it("reads content stored before allowMultiple existed as single choice", () => {
		const { allowMultiple: _left, ...stored } = single;

		const lookup = registry().readContent("io.github.m-messer.engageed.mcq", 1, stored);

		expect(lookup).toEqual({ status: "ok", value: single });
	});

	it("refuses content with fewer than two options or more than ten", () => {
		const one = { allowMultiple: false, options: single.options.slice(0, 1) };
		const eleven = {
			allowMultiple: false,
			options: Array.from({ length: 11 }, (_, index) => ({
				id: `6f1c8d3a-1b2c-4d5e-8f90-1234567890${String(index).padStart(2, "0")}`,
				text: `Option ${index}`,
				correct: false,
			})),
		};

		expect(registry().readContent("io.github.m-messer.engageed.mcq", 1, one).status).toBe("invalid");
		expect(registry().readContent("io.github.m-messer.engageed.mcq", 1, eleven).status).toBe("invalid");
	});

	it("refuses a content version the plugin does not have", () => {
		expect(registry().readContent("io.github.m-messer.engageed.mcq", 2, selectAll).status).toBe("invalid");
		expect(registry().readContent("io.github.m-messer.engageed.mcq", 0, selectAll).status).toBe("invalid");
	});
});

describe("the mcq plugin parses input and answers like the shared schemas (F3)", () => {
	it("keeps an option's id lower-cased and refuses the same id twice", () => {
		const ok = registry().parseContentInput("io.github.m-messer.engageed.mcq", {
			options: [
				{ id: FIRST.toUpperCase(), text: "A", correct: true },
				{ text: "B", correct: false },
			],
		});
		const twice = registry().parseContentInput("io.github.m-messer.engageed.mcq", {
			options: [
				{ id: FIRST, text: "A", correct: true },
				{ id: FIRST, text: "B", correct: false },
			],
		});

		expect(ok).toEqual({
			status: "ok",
			value: {
				options: [
					{ id: FIRST, text: "A", correct: true },
					{ text: "B", correct: false },
				],
			},
		});
		expect(twice.status).toBe("invalid");
	});

	it("takes the options chosen, lower-cased, and refuses none, a repeat, or a field it does not know", () => {
		expect(registry().parseAnswer({ type: "io.github.m-messer.engageed.mcq", optionIds: [FIRST.toUpperCase()] })).toEqual({
			status: "ok",
			value: { type: "io.github.m-messer.engageed.mcq", optionIds: [FIRST] },
		});
		expect(registry().parseAnswer({ type: "io.github.m-messer.engageed.mcq", optionIds: [] }).status).toBe("invalid");
		expect(registry().parseAnswer({ type: "io.github.m-messer.engageed.mcq", optionIds: [FIRST, FIRST] }).status).toBe("invalid");
		expect(registry().parseAnswer({ type: "io.github.m-messer.engageed.mcq", optionIds: [FIRST], correct: true }).status).toBe("invalid");
	});
});

describe("the mcq plugin summarises like summariseResponses (F3)", () => {
	const entries = [
		{ answer: answer(FIRST), evaluation: null },
		{ answer: answer(FIRST, THIRD), evaluation: null },
		{ answer: answer(SECOND), evaluation: null },
		{ answer: answer(UNKNOWN, FIRST), evaluation: null },
	];

	it("gives the same tally, with a count for every option in display order", () => {
		const subject = question(selectAll);

		const lookup = registry().summarise(subject, entries, []);

		expect(lookup).toEqual({ status: "ok", value: summariseResponses(subject, entries, []) });
		expect(lookup).toEqual({
			status: "ok",
			value: {
				type: "io.github.m-messer.engageed.mcq",
				responseCount: 4,
				options: [
					{ optionId: FIRST, count: 3 },
					{ optionId: SECOND, count: 1 },
					{ optionId: THIRD, count: 1 },
				],
			},
		});
	});

	it("gives zero counts and a zero response count with no answers", () => {
		const subject = question(selectAll);

		expect(registry().summarise(subject, [], [])).toEqual({ status: "ok", value: summariseResponses(subject, [], []) });
	});

	it("leaves out an answer of another type, from the tally and the count", () => {
		const subject = question(selectAll);
		const mixed = [...entries, { answer: { type: "io.github.m-messer.engageed.stack", latex: "x" } as unknown as Entry["answer"], evaluation: null }];

		const lookup = registry().summarise(subject, mixed, []);

		expect(lookup).toEqual({ status: "ok", value: summariseResponses(subject, mixed, []) });
		expect(lookup.status === "ok" && lookup.value.responseCount).toBe(4);
	});
});

describe("the mcq plugin gives feedback like feedbackFor (F3)", () => {
	const cases: Array<[string, McqContent, string[] | null]> = [
		["no answer, select-all", selectAll, null],
		["exactly the right set", selectAll, [FIRST, THIRD]],
		["part of the right set", selectAll, [FIRST]],
		["right and wrong together", selectAll, [FIRST, SECOND]],
		["only a wrong option", selectAll, [SECOND]],
		["an option the question does not have", selectAll, [UNKNOWN]],
		["the right option, single choice", single, [FIRST]],
		["a wrong option, single choice", single, [SECOND]],
		["any option of a poll", poll, [SECOND]],
	];

	it.each(cases)("agrees for %s", (_name, content, chosen) => {
		const subject = question(content);
		const given = chosen === null ? null : answer(...chosen);

		const lookup = registry().feedbackFor(subject, given, null, []);

		expect(lookup).toEqual({ status: "ok", value: feedbackFor(subject, given) });
	});

	it("gives the verdicts unanswered, correct, partlyCorrect, incorrect and ungraded", () => {
		const verdictOf = (content: McqContent, chosen: string[] | null) => {
			const lookup = registry().feedbackFor(question(content), chosen === null ? null : answer(...chosen), null, []);
			return lookup.status === "ok" ? lookup.value.verdict : lookup.status;
		};

		expect(verdictOf(selectAll, null)).toBe("unanswered");
		expect(verdictOf(selectAll, [FIRST, THIRD])).toBe("correct");
		expect(verdictOf(selectAll, [FIRST])).toBe("partlyCorrect");
		expect(verdictOf(selectAll, [SECOND])).toBe("incorrect");
		expect(verdictOf(poll, [FIRST])).toBe("ungraded");
	});

	it("lists the correct option ids in display order whatever was chosen", () => {
		const lookup = registry().feedbackFor(question(selectAll), answer(SECOND), null, []);

		expect(lookup.status === "ok" && lookup.value.correctOptionIds).toEqual([FIRST, THIRD]);
	});

	it("counts an answer of another type as none", () => {
		const other = { type: "io.github.m-messer.engageed.stack", latex: "x" };

		const lookup = registry().feedbackFor(question(selectAll), other, null, []);

		expect(lookup.status === "ok" && lookup.value.verdict).toBe("unanswered");
	});
});
