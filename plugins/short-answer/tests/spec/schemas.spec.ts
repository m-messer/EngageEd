import { describe, expect, it } from "vitest";
import type * as Source from "../../src/schemas.js";
import { sourceFile } from "../support/source.js";

const schemas = await sourceFile<typeof Source>("schemas");

/*
 * F16, the contract: a short answer question's content, its student content, a
 * student's answer, its results and its feedback (AC1, AC2, AC3, AC4, AC6).
 */

type Parsed = { success: boolean; error?: { issues: { message: string; path: PropertyKey[] }[] } };
const firstMessage = (result: Parsed) => result.error?.issues[0]?.message;
const firstPath = (result: Parsed) => result.error?.issues[0]?.path;

const SESSION_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const QUESTION_ID = "0d4f6a2b-3c5d-4e6f-9a0b-1c2d3e4f5a6b";

describe("the type", () => {
	it("is the plugin's reverse domain name id", () => {
		expect(schemas.SHORT_ANSWER_TYPE).toBe("io.github.m-messer.engageed.short-answer");
	});

	it("takes answers of up to 60 characters and up to 20 accepted answers", () => {
		expect(schemas.SHORT_ANSWER_MAX_LENGTH).toBe(60);
		expect(schemas.SHORT_ANSWER_MAX_ACCEPTED_ANSWERS).toBe(20);
	});
});

describe("stored content", () => {
	it("defaults both matching options to off and shows 10 groups, so a bare row parses", () => {
		expect(schemas.shortAnswerContentSchema.parse({ acceptedAnswers: ["Paris"] })).toEqual({
			acceptedAnswers: ["Paris"],
			caseSensitive: false,
			ignoreAccents: false,
			maxGroups: 10,
		});
	});

	it("may have no accepted answers, which makes the question a poll", () => {
		expect(schemas.shortAnswerContentSchema.parse({ acceptedAnswers: [] }).acceptedAnswers).toEqual([]);
	});
});

describe("the instructor's content", () => {
	const valid = { acceptedAnswers: ["Paris"] };

	it("leaves the options out when the client does, so its body is sent as it was built", () => {
		expect(schemas.shortAnswerContentInputSchema.parse(valid)).toEqual({ acceptedAnswers: ["Paris"] });
	});

	it("trims each accepted answer", () => {
		expect(schemas.shortAnswerContentInputSchema.parse({ acceptedAnswers: ["  carbon dioxide "] }).acceptedAnswers).toEqual(["carbon dioxide"]);
	});

	it("takes no accepted answers, for a poll", () => {
		expect(schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: [] }).success).toBe(true);
	});

	it("takes 20 accepted answers and refuses one more", () => {
		const answers = Array.from({ length: schemas.SHORT_ANSWER_MAX_ACCEPTED_ANSWERS + 1 }, (_, index) => `answer ${index}`);

		expect(schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: answers.slice(0, -1) }).success).toBe(true);
		const result = schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: answers });
		expect(firstMessage(result)).toBe(`A short answer question can have at most ${schemas.SHORT_ANSWER_MAX_ACCEPTED_ANSWERS} accepted answers.`);
	});

	it("refuses an empty accepted answer", () => {
		const result = schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: ["Paris", "   "] });

		expect(firstMessage(result)).toBe("You must enter each accepted answer.");
		expect(firstPath(result)).toEqual(["acceptedAnswers", 1]);
	});

	it("refuses an accepted answer over 60 characters", () => {
		const result = schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: ["x".repeat(schemas.SHORT_ANSWER_MAX_LENGTH + 1)] });

		expect(firstMessage(result)).toBe(`An accepted answer must be at most ${schemas.SHORT_ANSWER_MAX_LENGTH} characters long.`);
	});

	it("counts the length after trimming", () => {
		const padded = `  ${"x".repeat(schemas.SHORT_ANSWER_MAX_LENGTH)}  `;

		expect(schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: [padded] }).success).toBe(true);
	});

	it("refuses an accepted answer of only punctuation, which matches nothing", () => {
		const result = schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: ["?!"] });

		expect(firstMessage(result)).toBe("Each accepted answer needs a letter, a number or a symbol besides . ! and ?.");
	});

	it("refuses an accepted answer with a control character", () => {
		const result = schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: ["Par\u0007is"] });

		expect(firstMessage(result)).toBe("An accepted answer cannot contain control or invisible characters.");
	});

	it("refuses an accepted answer with an invisible format character, which would never match", () => {
		for (const character of ["\u200b", "\u200f", "\u202a", "\u202e", "\u2060", "\u2064", "\u2066", "\u2069", "\ufeff"]) {
			const result = schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: [`Par${character}is`] });

			expect(firstMessage(result)).toBe("An accepted answer cannot contain control or invisible characters.");
		}
		expect(schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: ["\ufeffParis"] }).success).toBe(false);
	});

	it("refuses an accepted answer that is empty once the question's own options are applied", () => {
		const result = schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: ["\u0301\u0302"], ignoreAccents: true });

		expect(firstMessage(result)).toBe("Each accepted answer needs a letter, a number or a symbol besides . ! and ?.");
		expect(firstPath(result)).toEqual(["acceptedAnswers", 0]);
		expect(schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: ["\u0301\u0302"] }).success).toBe(true);
	});

	it("stores a tab in an accepted answer as a space", () => {
		const result = schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: ["carbon\tdioxide"] });

		expect(result.data?.acceptedAnswers).toEqual(["carbon dioxide"]);
	});

	it("refuses two accepted answers that match each other, naming the second", () => {
		const result = schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: ["Paris", "London", "paris."] });

		expect(firstMessage(result)).toBe('"paris." is the same answer as "Paris".');
		expect(firstPath(result)).toEqual(["acceptedAnswers", 2]);
	});

	it("compares accepted answers by the question's own matching options", () => {
		expect(schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: ["Paris", "paris"], caseSensitive: true }).success).toBe(true);
		expect(schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: ["résumé", "resume"] }).success).toBe(true);
		expect(schemas.shortAnswerContentInputSchema.safeParse({ acceptedAnswers: ["résumé", "resume"], ignoreAccents: true }).success).toBe(false);
	});

	it("refuses a number of groups to show outside 1 to 50", () => {
		expect(schemas.shortAnswerContentInputSchema.safeParse({ ...valid, maxGroups: 0 }).success).toBe(false);
		expect(schemas.shortAnswerContentInputSchema.safeParse({ ...valid, maxGroups: 51 }).success).toBe(false);
		expect(schemas.shortAnswerContentInputSchema.safeParse({ ...valid, maxGroups: 25 }).success).toBe(true);
	});

	it("sits in the question envelope under the type", () => {
		const result = schemas.shortAnswerQuestionInputSchema.safeParse({ type: schemas.SHORT_ANSWER_TYPE, prompt: "Capital of France?", content: valid });

		expect(result.success).toBe(true);
	});
});

describe("the student's content (AC2)", () => {
	it("holds only the answer's length limit", () => {
		expect(schemas.shortAnswerStudentContentSchema.parse({ maxLength: schemas.SHORT_ANSWER_MAX_LENGTH })).toEqual({ maxLength: 60 });
	});

	it("refuses content that would give an accepted answer away", () => {
		const result = schemas.shortAnswerStudentContentSchema.safeParse({ maxLength: 60, acceptedAnswers: ["Paris"] });

		expect(result.success).toBe(false);
	});

	it("sits in the student's question envelope", () => {
		const question = { id: QUESTION_ID, type: schemas.SHORT_ANSWER_TYPE, prompt: "Capital of France?", content: { maxLength: 60 } };

		expect(schemas.shortAnswerStudentQuestionSchema.safeParse(question).success).toBe(true);
	});
});

describe("a student's answer (AC3)", () => {
	const answer = (text: string) => schemas.shortAnswerAnswerSchema.safeParse({ type: schemas.SHORT_ANSWER_TYPE, text });

	it("takes a word or a short phrase and trims it", () => {
		expect(schemas.shortAnswerAnswerSchema.parse({ type: schemas.SHORT_ANSWER_TYPE, text: "  carbon dioxide " }).text).toBe("carbon dioxide");
	});

	it("refuses an empty or whitespace-only answer", () => {
		expect(firstMessage(answer(""))).toBe("You must enter an answer.");
		expect(firstMessage(answer(" \t "))).toBe("You must enter an answer.");
	});

	it("refuses an answer over 60 characters", () => {
		expect(firstMessage(answer("x".repeat(schemas.SHORT_ANSWER_MAX_LENGTH + 1)))).toBe(
			`Your answer must be at most ${schemas.SHORT_ANSWER_MAX_LENGTH} characters long.`,
		);
	});

	it("refuses an answer of only punctuation", () => {
		expect(firstMessage(answer("?"))).toBe("Your answer needs a letter, a number or a symbol besides . ! and ?.");
	});

	it("refuses control characters, C1 and DEL included, but takes a tab", () => {
		expect(firstMessage(answer("Par\u0000is"))).toBe("Your answer cannot contain control or invisible characters.");
		expect(firstMessage(answer("Par\u0085is"))).toBe("Your answer cannot contain control or invisible characters.");
		expect(firstMessage(answer("Par\u007fis"))).toBe("Your answer cannot contain control or invisible characters.");
		expect(answer("carbon\tdioxide").success).toBe(true);
	});

	it("refuses invisible format characters", () => {
		for (const character of ["\u200b", "\u200e", "\u202d", "\u2062", "\u2067", "\ufeff"]) {
			expect(firstMessage(answer(`Par${character}is`))).toBe("Your answer cannot contain control or invisible characters.");
		}
		expect(firstMessage(answer("\ufeffParis"))).toBe("Your answer cannot contain control or invisible characters.");
	});

	it("replaces a tab with a space in the text it keeps", () => {
		expect(answer("carbon\tdioxide").data?.text).toBe("carbon dioxide");
	});

	it("keeps markup and maths as text", () => {
		expect(answer("<img src=x onerror=alert(1)>").success).toBe(true);
		expect(answer("$x$").success).toBe(true);
	});

	it("refuses a field it does not know", () => {
		expect(schemas.shortAnswerAnswerSchema.safeParse({ type: schemas.SHORT_ANSWER_TYPE, text: "Paris", extra: 1 }).success).toBe(false);
	});
});

describe("results (AC4)", () => {
	const base = () => ({ sessionId: SESSION_ID, questionId: QUESTION_ID, version: 1, responseCount: 3, type: schemas.SHORT_ANSWER_TYPE });

	it("holds groups of answers by text, with counts and whether each is accepted, and the rest as Other", () => {
		const results = { ...base(), groups: [{ text: "Paris", count: 2, correct: true }], otherCount: 1 };

		expect(schemas.shortAnswerResultsSchema.parse(results)).toEqual(results);
	});

	it("holds at most 50 groups", () => {
		const groups = Array.from({ length: 51 }, (_, index) => ({ text: `answer ${index}`, count: 1, correct: false }));

		expect(schemas.shortAnswerResultsSchema.safeParse({ ...base(), groups, otherCount: 0 }).success).toBe(false);
	});
});

describe("feedback (AC6)", () => {
	it("holds the accepted answers beside the verdict", () => {
		const feedback = { type: schemas.SHORT_ANSWER_TYPE, verdict: "correct", explanation: "", acceptedAnswers: ["Paris"] };

		expect(schemas.shortAnswerFeedbackSchema.parse(feedback)).toEqual(feedback);
	});
});
