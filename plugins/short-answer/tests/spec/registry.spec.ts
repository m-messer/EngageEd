import { type AnswerGroup, createQuestionRegistry } from "@engageed/plugin-sdk";
import { describe, expect, it } from "vitest";
import { SHORT_ANSWER_TYPE } from "../../src/schemas.js";
import { sharedPlugin } from "../support/plugin.js";

/*
 * F16 (AC1, AC3, AC4, AC6): through a registry built from the short answer
 * plugin alone, reading content, parsing input and answers, summarising and
 * feedback do what the contract says. Core has no part in it: a type with no
 * checker ignores the answer groups the registry is given.
 */

const registry = () => createQuestionRegistry([sharedPlugin()]);

const subject = (content: object) => ({ type: SHORT_ANSWER_TYPE, content });
const answer = (text: string) => ({ type: SHORT_ANSWER_TYPE, text });
const entry = (text: string) => ({ answer: answer(text), evaluation: null });

const stored = { acceptedAnswers: ["Paris"], caseSensitive: false, ignoreAccents: false, maxGroups: 10 };

const STRANGER_GROUP: AnswerGroup = {
	id: "9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
	position: 0,
	canonical: "Berlin",
	correct: true,
};

describe("the short answer plugin reads content", () => {
	it("reads stored content at version 1", () => {
		expect(registry().readContent(SHORT_ANSWER_TYPE, 1, stored)).toEqual({ status: "ok", value: stored });
	});

	it("fills the defaults of a row stored without its options", () => {
		const lookup = registry().readContent(SHORT_ANSWER_TYPE, 1, { acceptedAnswers: [] });

		expect(lookup).toEqual({ status: "ok", value: { acceptedAnswers: [], caseSensitive: false, ignoreAccents: false, maxGroups: 10 } });
	});

	it("refuses a content version the plugin does not have", () => {
		expect(registry().readContent(SHORT_ANSWER_TYPE, 2, stored).status).toBe("invalid");
		expect(registry().readContent(SHORT_ANSWER_TYPE, 0, stored).status).toBe("invalid");
	});
});

describe("the short answer plugin parses input and answers", () => {
	it("takes no accepted answers, as a poll", () => {
		expect(registry().parseContentInput(SHORT_ANSWER_TYPE, { acceptedAnswers: [] }).status).toBe("ok");
	});

	it("refuses two accepted answers that match once normalised, naming the second", () => {
		const lookup = registry().parseContentInput(SHORT_ANSWER_TYPE, { acceptedAnswers: ["Paris", " paris. "] });

		expect(lookup.status).toBe("invalid");
		expect(lookup.status === "invalid" && lookup.issues.join(" ")).toContain("paris");
	});

	it("refuses an empty accepted answer and one over 60 characters", () => {
		expect(registry().parseContentInput(SHORT_ANSWER_TYPE, { acceptedAnswers: [" "] }).status).toBe("invalid");
		expect(registry().parseContentInput(SHORT_ANSWER_TYPE, { acceptedAnswers: ["x".repeat(61)] }).status).toBe("invalid");
	});

	it("takes the text of an answer, trimmed", () => {
		expect(registry().parseAnswer(answer("  Paris "))).toEqual({ status: "ok", value: answer("Paris") });
	});

	it("refuses an answer that is empty, too long, has a control character, or has a field it does not know", () => {
		expect(registry().parseAnswer(answer("   ")).status).toBe("invalid");
		expect(registry().parseAnswer(answer("x".repeat(61))).status).toBe("invalid");
		expect(registry().parseAnswer(answer("Par\u0000is")).status).toBe("invalid");
		expect(registry().parseAnswer({ ...answer("Paris"), correct: true }).status).toBe("invalid");
	});
});

describe("the short answer plugin summarises", () => {
	const entries = [entry("Paris"), entry(" paris "), entry("PARIS."), entry("Lyon")];

	it("gives the groups, with the type and the number of answers", () => {
		const lookup = registry().summarise(subject(stored), entries, []);

		expect(lookup).toEqual({
			status: "ok",
			value: {
				type: SHORT_ANSWER_TYPE,
				responseCount: 4,
				groups: [
					{ text: "Paris", count: 3, correct: true },
					{ text: "Lyon", count: 1, correct: false },
				],
				otherCount: 0,
			},
		});
	});

	it("ignores the answer groups it is given, as the type has no checker", () => {
		const without = registry().summarise(subject(stored), entries, []);

		const given = registry().summarise(subject(stored), entries, [STRANGER_GROUP]);

		expect(given).toEqual(without);
		expect(JSON.stringify(given)).not.toContain("Berlin");
	});

	it("leaves out an answer of another type, from the tally and the count", () => {
		const mixed = [...entries, { answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [] } as never, evaluation: null }];

		const lookup = registry().summarise(subject(stored), mixed, []);

		expect(lookup.status === "ok" && lookup.value.responseCount).toBe(4);
	});

	it("gives no groups and a zero count with no answers", () => {
		const lookup = registry().summarise(subject(stored), [], []);

		expect(lookup).toEqual({ status: "ok", value: { type: SHORT_ANSWER_TYPE, responseCount: 0, groups: [], otherCount: 0 } });
	});
});

describe("the short answer plugin gives feedback", () => {
	const verdictOf = (content: object, given: unknown) => {
		const lookup = registry().feedbackFor(subject(content), given as never, null, []);
		return lookup.status === "ok" ? lookup.value.verdict : lookup.status;
	};

	it("gives the verdicts unanswered, correct, incorrect and ungraded", () => {
		expect(verdictOf(stored, null)).toBe("unanswered");
		expect(verdictOf(stored, answer("paris."))).toBe("correct");
		expect(verdictOf(stored, answer("Lyon"))).toBe("incorrect");
		expect(verdictOf({ ...stored, acceptedAnswers: [] }, answer("Lyon"))).toBe("ungraded");
	});

	it("lists the accepted answers beside the verdict", () => {
		const lookup = registry().feedbackFor(subject({ ...stored, acceptedAnswers: ["Paris", "Lutetia"] }), answer("Lyon"), null, []);

		expect(lookup.status === "ok" && lookup.value).toMatchObject({ type: SHORT_ANSWER_TYPE, verdict: "incorrect", acceptedAnswers: ["Paris", "Lutetia"] });
	});

	it("counts an answer of another type as none", () => {
		expect(verdictOf(stored, { type: "io.github.m-messer.engageed.mcq", optionIds: [] })).toBe("unanswered");
	});
});
