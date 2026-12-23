import { type AnswerEvaluation, type AnswerGroup, createQuestionRegistry } from "@engageed/plugin-sdk";
import { describe, expect, it } from "vitest";
import { feedbackForStack, summariseStack, type StackAnswer, type StackContent } from "../../src/schemas.js";
import { sharedPlugin } from "../support/plugin.js";

/*
 * F14, slice first-party (F3): through a registry built from the stack
 * plugin alone, reading content, summarising and feedback agree with the
 * plugin's own summariser and feedbacker, which @engageed/shared's unions
 * dispatched to before they retired, on fixtures like the shared specs'.
 */

type Entry = { answer: { type: string }; evaluation: AnswerEvaluation | null };

/** The tally the plugin must give: the summariser over the question's own answers, with their count. */
function summariseResponses(subject: { content: StackContent }, entries: readonly Entry[], groups: readonly AnswerGroup[]) {
	const own = entries.filter((entry) => entry.answer.type === "io.github.m-messer.engageed.stack") as unknown as Parameters<typeof summariseStack>[1];
	return { ...summariseStack(subject.content, own, groups), responseCount: own.length };
}

/** The feedback the plugin must give: the feedbacker over the answer when it is the question's own. */
function feedbackFor(
	subject: { content: StackContent },
	given: StackAnswer | null,
	evaluation: AnswerEvaluation | null,
	groups: readonly AnswerGroup[],
) {
	return feedbackForStack(subject.content, given, evaluation, groups);
}

const FIRST_GROUP = "6f1c8d3a-1b2c-4d5e-8f90-1234567890ab";
const SECOND_GROUP = "7a2d9e4b-2c3d-4e6f-9a01-234567890abc";
const STRANGER_GROUP = "9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

const content = { teacherAnswer: "(x-1)(x+1)", answerTest: "FacForm" as const, maxGroups: 10 };

const subject = { type: "io.github.m-messer.engageed.stack" as const, content };

const groups: AnswerGroup[] = [
	{ id: FIRST_GROUP, position: 0, canonical: "(x-1)(x+1)", correct: true },
	{ id: SECOND_GROUP, position: 1, canonical: "x^2-1", correct: false },
];

const answer = (latex: string) => ({ type: "io.github.m-messer.engageed.stack" as const, latex });

const inGroup = (groupId: string | null, correct: boolean): AnswerEvaluation => ({ status: "evaluated", correct, groupId, canonical: null });

const failed: AnswerEvaluation = { status: "failed", reason: "timeout" };

const entries = [
	{ answer: answer("a"), evaluation: inGroup(FIRST_GROUP, true) },
	{ answer: answer("b"), evaluation: inGroup(SECOND_GROUP, false) },
	{ answer: answer("c"), evaluation: inGroup(SECOND_GROUP, false) },
	{ answer: answer("d"), evaluation: inGroup(null, false) },
	{ answer: answer("e"), evaluation: inGroup(STRANGER_GROUP, false) },
	{ answer: answer("f"), evaluation: failed },
	{ answer: answer("g"), evaluation: null },
];

function registry() {
	return createQuestionRegistry([sharedPlugin()]);
}

describe("the stack plugin reads content like the shared schema (F3)", () => {
	it("reads stored content at version 1 as the stored schema does", () => {
		expect(registry().readContent("io.github.m-messer.engageed.stack", 1, content)).toEqual({ status: "ok", value: content });
	});

	it("reads content stored without maxGroups as 10", () => {
		const { maxGroups: _left, ...stored } = content;

		expect(registry().readContent("io.github.m-messer.engageed.stack", 1, stored)).toEqual({ status: "ok", value: { ...content, maxGroups: 10 } });
	});

	it("refuses content with no teacher answer, an answer test STACK has that EngageEd does not offer, or a maxGroups outside 1 to 50", () => {
		const read = (stored: unknown) => registry().readContent("io.github.m-messer.engageed.stack", 1, stored).status;

		expect(read({ answerTest: "FacForm", maxGroups: 10 })).toBe("invalid");
		expect(read({ ...content, answerTest: "NumRelative" })).toBe("invalid");
		expect(read({ ...content, maxGroups: 0 })).toBe("invalid");
		expect(read({ ...content, maxGroups: 51 })).toBe("invalid");
	});

	it("refuses a content version the plugin does not have", () => {
		expect(registry().readContent("io.github.m-messer.engageed.stack", 2, content).status).toBe("invalid");
		expect(registry().readContent("io.github.m-messer.engageed.stack", 0, content).status).toBe("invalid");
	});
});

describe("the stack plugin parses input and answers like the shared schemas (F3)", () => {
	it.each(["AlgEquiv", "EqualComAss", "FacForm", "Expanded"])("takes the teacher answer trimmed with the answer test %s", (answerTest) => {
		const lookup = registry().parseContentInput("io.github.m-messer.engageed.stack", { teacherAnswer: " (x-1)(x+1) ", answerTest, maxGroups: 5 });

		expect(lookup).toEqual({ status: "ok", value: { teacherAnswer: "(x-1)(x+1)", answerTest, maxGroups: 5 } });
	});

	it("refuses no teacher answer, a blank one, no answer test, one STACK has that EngageEd does not offer and a maxGroups of 0", () => {
		const parse = (sent: unknown) => registry().parseContentInput("io.github.m-messer.engageed.stack", sent).status;

		expect(parse({ answerTest: "AlgEquiv" })).toBe("invalid");
		expect(parse({ teacherAnswer: "   ", answerTest: "AlgEquiv" })).toBe("invalid");
		expect(parse({ teacherAnswer: "x" })).toBe("invalid");
		expect(parse({ teacherAnswer: "x", answerTest: "NumRelative" })).toBe("invalid");
		expect(parse({ teacherAnswer: "x", answerTest: "AlgEquiv", maxGroups: 0 })).toBe("invalid");
	});

	it("does not read maths expression content as STACK content", () => {
		expect(registry().parseContentInput("io.github.m-messer.engageed.stack", { acceptedAnswers: ["x"] }).status).toBe("invalid");
	});


	it("takes an answer as trimmed LaTeX and refuses empty, too long, control characters or extra fields", () => {
		const parse = (value: unknown) => registry().parseAnswer(value);

		expect(parse({ type: "io.github.m-messer.engageed.stack", latex: " x+1 " })).toEqual({ status: "ok", value: { type: "io.github.m-messer.engageed.stack", latex: "x+1" } });
		expect(parse({ type: "io.github.m-messer.engageed.stack", latex: "x".repeat(500) }).status).toBe("ok");
		expect(parse({ type: "io.github.m-messer.engageed.stack", latex: "x".repeat(501) }).status).toBe("invalid");
		expect(parse({ type: "io.github.m-messer.engageed.stack", latex: "   " }).status).toBe("invalid");
		expect(parse({ type: "io.github.m-messer.engageed.stack", latex: "x\u0007" }).status).toBe("invalid");
		expect(parse({ type: "io.github.m-messer.engageed.stack", latex: "x", correct: true }).status).toBe("invalid");
	});
});

describe("the stack plugin summarises like summariseResponses (F3)", () => {
	it("gives the same tally, every answer counted in exactly one place", () => {
		const lookup = registry().summarise(subject, entries, groups);

		expect(lookup).toEqual({ status: "ok", value: summariseResponses(subject, entries, groups) });
		expect(lookup).toEqual({
			status: "ok",
			value: {
				type: "io.github.m-messer.engageed.stack",
				responseCount: 7,
				groups: [
					{ id: SECOND_GROUP, latex: "x^2-1", count: 2, correct: false },
					{ id: FIRST_GROUP, latex: "(x-1)(x+1)", count: 1, correct: true },
				],
				otherCount: 2,
				checkingCount: 1,
				uncheckedCount: 1,
			},
		});
	});

	it("lists every group given with a zero count when no answer is in it", () => {
		const lookup = registry().summarise(subject, [], groups);

		expect(lookup).toEqual({ status: "ok", value: summariseResponses(subject, [], groups) });
		expect(lookup.status === "ok" && lookup.value.groups).toEqual([
			{ id: FIRST_GROUP, latex: "(x-1)(x+1)", count: 0, correct: true },
			{ id: SECOND_GROUP, latex: "x^2-1", count: 0, correct: false },
		]);
	});

	it("leaves out an answer of another type, from the tally and the count", () => {
		const mixed = [...entries, { answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [] } as never, evaluation: null }];

		const lookup = registry().summarise(subject, mixed, groups);

		expect(lookup).toEqual({ status: "ok", value: summariseResponses(subject, mixed, groups) });
		expect(lookup.status === "ok" && lookup.value.responseCount).toBe(7);
	});
});

describe("the stack plugin gives feedback like feedbackFor (F3)", () => {
	const cases: Array<[string, ReturnType<typeof answer> | null, AnswerEvaluation | null, string, boolean]> = [
		["no answer", null, null, "unanswered", false],
		["an answer not checked yet", answer("x"), null, "checking", false],
		["a failed check", answer("x"), failed, "ungraded", true],
		["a correct check", answer("x"), inGroup(FIRST_GROUP, true), "correct", false],
		["an incorrect check", answer("x"), inGroup(SECOND_GROUP, false), "incorrect", false],
		["an incorrect check beyond the cap of groups", answer("x"), inGroup(null, false), "incorrect", false],
	];

	it.each(cases)("agrees for %s", (_name, given, evaluation, verdict, checkFailed) => {
		const lookup = registry().feedbackFor(subject, given, evaluation, groups);

		expect(lookup).toEqual({ status: "ok", value: feedbackFor(subject, given, evaluation, groups) });
		expect(lookup).toEqual({
			status: "ok",
			value: { type: "io.github.m-messer.engageed.stack", verdict, checkFailed, acceptedAnswers: ["(x-1)(x+1)"] },
		});
	});

	it("counts an answer of another type as none", () => {
		const lookup = registry().feedbackFor(subject, { type: "io.github.m-messer.engageed.mcq", optionIds: [] }, null, groups);

		expect(lookup.status === "ok" && lookup.value.verdict).toBe("unanswered");
	});
});
