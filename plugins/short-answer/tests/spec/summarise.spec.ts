import type { AnswerEvaluation } from "@engageed/plugin-sdk";
import { describe, expect, it } from "vitest";
import { SHORT_ANSWER_TYPE, shortAnswerResultsSchema, type ShortAnswerContent } from "../../src/schemas.js";
import { sharedExport } from "../support/plugin.js";

/*
 * F16 (AC4, AC5, AC7): the pure summariser groups typed answers by their
 * normalised text. Each group is labelled with its most common spelling, and
 * is correct when it matches an accepted answer under the question's
 * options. It is looked up at run time, so before it exists each test fails
 * on what it checks.
 */

interface Entry {
	answer: { type: typeof SHORT_ANSWER_TYPE; text: string };
	evaluation: AnswerEvaluation | null;
}

type Summarise = (
	content: ShortAnswerContent,
	entries: readonly Entry[],
) => { groups: { text: string; count: number; correct: boolean }[]; otherCount: number };

const summarise: Summarise = (content, entries) => sharedExport<Summarise>("summariseShortAnswer")(content, entries);

const entry = (text: string, evaluation: AnswerEvaluation | null = null): Entry => ({
	answer: { type: SHORT_ANSWER_TYPE, text },
	evaluation,
});
const entries = (...texts: string[]) => texts.map((text) => entry(text));

const content = (overrides: Partial<ShortAnswerContent> = {}): ShortAnswerContent => ({
	acceptedAnswers: ["Paris"],
	caseSensitive: false,
	ignoreAccents: false,
	maxGroups: 10,
	...overrides,
});

describe("summariseShortAnswer: grouping (AC5)", () => {
	it("puts Paris, paris with spaces and PARIS. in one correct group", () => {
		const result = summarise(content(), entries("Paris", "Paris", " paris ", "PARIS."));

		expect(result).toEqual({ groups: [{ text: "Paris", count: 4, correct: true }], otherCount: 0 });
	});

	it("keeps case apart, and the group wrong, when case matters", () => {
		const result = summarise(content({ caseSensitive: true }), entries("Paris", "Paris", "paris"));

		expect(result.groups).toEqual([
			{ text: "Paris", count: 2, correct: true },
			{ text: "paris", count: 1, correct: false },
		]);
	});

	it("keeps accents apart unless the question ignores them", () => {
		const accepted = content({ acceptedAnswers: ["résumé"] });

		const kept = summarise(accepted, entries("résumé", "resume"));
		const ignored = summarise({ ...accepted, ignoreAccents: true }, entries("résumé", "resume"));

		expect(kept.groups).toEqual([
			{ text: "resume", count: 1, correct: false },
			{ text: "résumé", count: 1, correct: true },
		]);
		expect(ignored.groups).toEqual([{ text: "résumé", count: 2, correct: true }]);
	});

	it("matches an accepted answer by its normalised text, whatever the spelling the instructor typed", () => {
		const result = summarise(content({ acceptedAnswers: ["  carbon   dioxide. "] }), entries("Carbon Dioxide", "carbon dioxide!"));

		expect(result.groups).toEqual([{ text: "Carbon Dioxide", count: 2, correct: true }]);
	});

	it("marks a group wrong when it matches no accepted answer, and every group of a poll wrong", () => {
		const wrong = summarise(content(), entries("Lyon", "Paris"));
		const poll = summarise(content({ acceptedAnswers: [] }), entries("Lyon", "Paris"));

		expect(wrong.groups.map(({ text, correct }) => ({ text, correct }))).toEqual([
			{ text: "Lyon", correct: false },
			{ text: "Paris", correct: true },
		]);
		expect(poll.groups.every((group) => !group.correct)).toBe(true);
		expect(poll.groups).toHaveLength(2);
	});

	it("gives no groups and no other answers for no entries", () => {
		expect(summarise(content(), [])).toEqual({ groups: [], otherCount: 0 });
	});

	it("groups from the answers alone, ignoring any stored check", () => {
		const checked: AnswerEvaluation = { status: "evaluated", correct: false, groupId: null, canonical: null };

		const result = summarise(content(), [entry("Paris", checked), entry("paris", { status: "failed", reason: "timeout" })]);

		expect(result.groups).toEqual([{ text: "Paris", count: 2, correct: true }]);
	});
});

describe("summariseShortAnswer: the label of a group", () => {
	it("is the most common spelling, trimmed and with its whitespace collapsed", () => {
		const result = summarise(content({ acceptedAnswers: ["le chatelier"] }), entries("le  chatelier", " le chatelier", "Le Chatelier", "le\tchatelier"));

		expect(result.groups).toEqual([{ text: "le chatelier", count: 4, correct: true }]);
	});

	it("breaks a tie between spellings by code-point order, whatever the order the answers came in", () => {
		const forward = summarise(content(), entries("paris", "Paris"));
		const backward = summarise(content(), entries("Paris", "paris"));

		expect(forward.groups[0].text).toBe("Paris");
		expect(backward).toEqual(forward);
	});

	it("gives the same result whatever the order of the entries", () => {
		const texts = ["Lyon", "paris", "Paris", "Nice", "lyon", "Lyon", "PARIS.", "nice"];

		const forward = summarise(content(), entries(...texts));
		const backward = summarise(content(), entries(...[...texts].reverse()));

		expect(backward).toEqual(forward);
	});

	it("keeps an answer's characters as typed, with no escaping or rendering (AC7)", () => {
		const markup = "<img src=x onerror=alert(1)>";

		const result = summarise(content(), entries(markup, "$x$", "**bold**"));

		expect(result.groups.map((group) => group.text).sort()).toEqual(["$x$", "**bold**", markup].sort());
	});
});

describe("summariseShortAnswer: the order of the groups (AC4)", () => {
	it("lists the largest group first and breaks a tie by text in code-point order", () => {
		const result = summarise(content({ acceptedAnswers: [], caseSensitive: true }), entries("b", "a", "c", "c", "c", "B", "a"));

		expect(result.groups.map(({ text, count }) => [text, count])).toEqual([
			["c", 3],
			["a", 2],
			["B", 1],
			["b", 1],
		]);
	});
});

describe("summariseShortAnswer: how many groups it holds", () => {
	const distinct = (count: number) => Array.from({ length: count }, (_, index) => `a${String(index).padStart(2, "0")}`);

	it("holds all of exactly 50 groups, with nothing in other", () => {
		const result = summarise(content({ acceptedAnswers: [] }), entries(...distinct(50)));

		expect(result.groups).toHaveLength(50);
		expect(result.otherCount).toBe(0);
	});

	it("keeps the largest 50 groups and counts the answers in the rest as other", () => {
		const result = summarise(content({ acceptedAnswers: [] }), entries(...distinct(60), "popular", "popular", "popular"));

		expect(result.groups).toHaveLength(50);
		expect(result.groups[0]).toEqual({ text: "popular", count: 3, correct: false });
		expect(result.groups[49].text).toBe("a48");
		expect(result.otherCount).toBe(11);
	});

	it("counts every answer of a smaller group in other, not every group", () => {
		const many = [...distinct(50).flatMap((text) => [text, text]), "x", "x", "x", "y"];

		const result = summarise(content({ acceptedAnswers: [] }), entries(...many));

		expect(result.groups).toHaveLength(50);
		expect(result.otherCount).toBe(3);
		const counted = result.groups.reduce((total, group) => total + group.count, 0) + result.otherCount;
		expect(counted).toBe(many.length);
	});

	it("gives results that parse with the plugin's results schema", () => {
		const result = summarise(content(), entries("Paris", "Lyon"));

		const parsed = shortAnswerResultsSchema.safeParse({
			type: SHORT_ANSWER_TYPE,
			sessionId: "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b",
			questionId: "0d4f6a2b-3c5d-4e6f-9a0b-1c2d3e4f5a6b",
			version: 1,
			responseCount: 2,
			...result,
		});
		expect(parsed.success).toBe(true);
	});
});
