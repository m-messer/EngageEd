import { describe, expect, it } from "vitest";
import {
	askQaQuestionRequestSchema,
	ownQaQuestionResponseSchema,
	ownQaQuestionsResponseSchema,
	QA_MAX_PER_SESSION,
	QA_PER_MINUTE_DEFAULT,
	QA_PER_MINUTE_MAX,
	QA_PER_MINUTE_MIN,
	QA_QUESTION_MAX_LENGTH,
	qaQuestionSchema,
	qaQuestionTextSchema,
	qaWithdrawnSchema,
	sessionQaResponseSchema,
	sessionQaSettingsSchema,
	sessionQaStateSchema,
	setSessionQaRequestSchema,
	tooManyQaQuestions,
	withdrawQaQuestionRequestSchema,
	type QaQuestion,
} from "../../src/qa.js";
import { groupQaQuestions } from "../../src/qa-groups.js";

/*
 * F18: audience questions (Q&A). A student asks questions while a live
 * session's Q&A is open, either all through the session because its
 * instructor switched Q&A on, or while a Q&A slot is on screen and open.
 * The instructor sees every question, never who asked it.
 */

const PARTICIPANT_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const QUESTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const ASKED_ID = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e";
const ASKED_AT = "2027-01-02T10:00:00.000Z";

function messagesOf(result: { success: boolean; error?: { issues: { message: string }[] } }): string[] {
	return result.error?.issues.map((issue) => issue.message) ?? [];
}

describe("the Q&A limits", () => {
	it("allows 200 characters a question, 1 to 30 a minute with 5 by default, and 1,000 a session", () => {
		expect(QA_QUESTION_MAX_LENGTH).toBe(200);
		expect(QA_PER_MINUTE_MIN).toBe(1);
		expect(QA_PER_MINUTE_MAX).toBe(30);
		expect(QA_PER_MINUTE_DEFAULT).toBe(5);
		expect(QA_MAX_PER_SESSION).toBe(1000);
	});

	it("says the session's own limit when a student asks too quickly", () => {
		expect(tooManyQaQuestions(5)).toBe("You can ask 5 questions a minute. Wait a moment and try again.");
		expect(tooManyQaQuestions(1)).toBe("You can ask 1 question a minute. Wait a moment and try again.");
	});
});

describe("qaQuestionTextSchema", () => {
	it("trims a question and keeps it otherwise as typed", () => {
		expect(qaQuestionTextSchema.parse("  Why does entropy <b>rise</b>? $x$  ")).toBe("Why does entropy <b>rise</b>? $x$");
	});

	it("takes 200 characters and refuses 201", () => {
		expect(qaQuestionTextSchema.safeParse("a".repeat(QA_QUESTION_MAX_LENGTH)).success).toBe(true);
		const tooLong = qaQuestionTextSchema.safeParse("a".repeat(QA_QUESTION_MAX_LENGTH + 1));
		expect(messagesOf(tooLong)).toEqual(["Your question must be at most 200 characters long."]);
	});

	it("refuses an empty question, line breaks, control and text-direction characters, and invisible text", () => {
		expect(messagesOf(qaQuestionTextSchema.safeParse("   "))).toEqual(["You must enter your question."]);
		expect(messagesOf(qaQuestionTextSchema.safeParse("Why\nnot?"))).toContain("Your question cannot contain line breaks or control characters.");
		expect(messagesOf(qaQuestionTextSchema.safeParse("Why ‮ton?"))).toContain("Your question cannot contain text-direction control characters.");
		expect(messagesOf(qaQuestionTextSchema.safeParse("​⠀"))).toContain("Your question must contain at least one visible character.");
	});
});

describe("setSessionQaRequestSchema", () => {
	it("switches Q&A on or off with the questions a student may ask a minute", () => {
		expect(setSessionQaRequestSchema.parse({ enabled: true, perMinute: 5 })).toEqual({ enabled: true, perMinute: 5 });
		expect(setSessionQaRequestSchema.parse({ enabled: false, perMinute: 30 })).toEqual({ enabled: false, perMinute: 30 });
	});

	it("refuses a limit outside 1 to 30, or not a whole number, in words", () => {
		expect(messagesOf(setSessionQaRequestSchema.safeParse({ enabled: true, perMinute: 0 }))).toEqual([
			"Questions a minute must be a whole number from 1 to 30.",
		]);
		expect(setSessionQaRequestSchema.safeParse({ enabled: true, perMinute: 31 }).success).toBe(false);
		expect(setSessionQaRequestSchema.safeParse({ enabled: true, perMinute: 2.5 }).success).toBe(false);
	});

	it("needs both fields and nothing else", () => {
		expect(setSessionQaRequestSchema.safeParse({ enabled: true }).success).toBe(false);
		expect(setSessionQaRequestSchema.safeParse({ perMinute: 5 }).success).toBe(false);
		expect(setSessionQaRequestSchema.safeParse({ enabled: true, perMinute: 5, extra: 1 }).success).toBe(false);
	});
});

describe("a session's Q&A, as its instructor and its students see it", () => {
	// The API slice puts these on the instructor's session (`qa`) and on
	// `session:state`, and so on a participant's session, as it starts
	// producing them.
	it("gives the instructor the Q&A settings", () => {
		expect(sessionQaSettingsSchema.parse({ enabled: true, perMinute: 5 })).toEqual({ enabled: true, perMinute: 5 });
		expect(sessionQaSettingsSchema.safeParse({ enabled: true, perMinute: 31 }).success).toBe(false);
	});

	it("tells everyone watching whether Q&A is open, whether the question on screen is a Q&A slot, and the limit", () => {
		expect(sessionQaStateSchema.parse({ open: true, slot: true, perMinute: 5 })).toEqual({ open: true, slot: true, perMinute: 5 });
		expect(sessionQaStateSchema.safeParse({ open: true, slot: false, perMinute: 0 }).success).toBe(false);
		expect(sessionQaStateSchema.safeParse({ open: true, perMinute: 5 }).success).toBe(false);
	});
});

describe("a student's own questions", () => {
	it("asks one question by its text alone", () => {
		expect(askQaQuestionRequestSchema.parse({ text: " Why? " })).toEqual({ text: "Why?" });
		expect(askQaQuestionRequestSchema.safeParse({ text: "Why?", questionId: QUESTION_ID }).success).toBe(false);
	});

	it("withdraws one by its id, in lower case", () => {
		expect(withdrawQaQuestionRequestSchema.parse({ id: ASKED_ID.toUpperCase() })).toEqual({ id: ASKED_ID });
		expect(withdrawQaQuestionRequestSchema.safeParse({ id: "not-an-id" }).success).toBe(false);
		expect(withdrawQaQuestionRequestSchema.safeParse({ id: ASKED_ID, text: "Why?" }).success).toBe(false);
	});

	it("gives back the question asked, and lists a student's own with nothing of the slot", () => {
		const own = { id: ASKED_ID, text: "Why?", askedAt: ASKED_AT };
		expect(ownQaQuestionResponseSchema.parse({ question: own })).toEqual({ question: own });
		expect(ownQaQuestionsResponseSchema.parse({ questions: [own] })).toEqual({ questions: [own] });
		expect(ownQaQuestionsResponseSchema.parse({ questions: [{ ...own, questionId: QUESTION_ID }] })).toEqual({ questions: [own] });
	});
});

describe("the instructor's list", () => {
	const asked = { id: ASKED_ID, text: "Why?", askedAt: ASKED_AT, questionId: QUESTION_ID };

	it("gives each question with when it was asked and the Q&A slot it was asked in, if any, never who asked it", () => {
		expect(qaQuestionSchema.parse(asked)).toEqual(asked);
		expect(qaQuestionSchema.parse({ ...asked, questionId: null }).questionId).toBeNull();
		expect(qaQuestionSchema.parse({ ...asked, participantId: PARTICIPANT_ID, displayName: "Ada" })).toEqual(asked);
	});

	it("lists a session's questions, at most 1,000", () => {
		expect(sessionQaResponseSchema.parse({ questions: [asked] })).toEqual({ questions: [asked] });
		const tooMany = Array.from({ length: QA_MAX_PER_SESSION + 1 }, () => asked);
		expect(sessionQaResponseSchema.safeParse({ questions: tooMany }).success).toBe(false);
	});

	it("names a withdrawn question by its id alone", () => {
		expect(qaWithdrawnSchema.parse({ id: ASKED_ID, text: "Why?" })).toEqual({ id: ASKED_ID });
	});
});

describe("groupQaQuestions", () => {
	let sequence = 0;
	function question(text: string, askedAt: string): QaQuestion {
		sequence += 1;
		return { id: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`, text, askedAt, questionId: null };
	}

	it("counts questions that differ only in case, spacing and final marks together", () => {
		const groups = groupQaQuestions([
			question("What is entropy?", "2027-01-02T10:00:00.000Z"),
			question("what is  entropy", "2027-01-02T10:01:00.000Z"),
			question("Why heat?", "2027-01-02T10:02:00.000Z"),
		]);
		expect(groups.map((group) => [group.text, group.count])).toEqual([
			["What is entropy?", 2],
			["Why heat?", 1],
		]);
	});

	it("keeps accents apart", () => {
		const groups = groupQaQuestions([question("résumé?", "2027-01-02T10:00:00.000Z"), question("resume?", "2027-01-02T10:01:00.000Z")]);
		expect(groups).toHaveLength(2);
	});

	it("labels a group by its most common spelling, the first asked on a tie", () => {
		const groups = groupQaQuestions([
			question("why HEAT", "2027-01-02T10:00:00.000Z"),
			question("Why heat?", "2027-01-02T10:01:00.000Z"),
			question("Why heat?", "2027-01-02T10:02:00.000Z"),
			question("WHY HEAT", "2027-01-02T10:03:00.000Z"),
		]);
		expect(groups[0].text).toBe("Why heat?");
		const tied = groupQaQuestions([question("b?", "2027-01-02T10:01:00.000Z"), question("B", "2027-01-02T10:00:00.000Z")]);
		expect(tied[0].text).toBe("B");
	});

	it("puts the most asked first, then the group first asked earliest, with its ids and first time", () => {
		const first = question("Late but popular", "2027-01-02T10:05:00.000Z");
		const second = question("late but popular", "2027-01-02T10:06:00.000Z");
		const early = question("Early", "2027-01-02T10:00:00.000Z");
		const later = question("Later", "2027-01-02T10:01:00.000Z");
		const groups = groupQaQuestions([later, first, early, second]);
		expect(groups.map((group) => group.text)).toEqual(["Late but popular", "Early", "Later"]);
		expect(groups[0]).toEqual({ text: "Late but popular", count: 2, ids: [first.id, second.id], firstAskedAt: first.askedAt });
	});

	it("gives nothing for no questions", () => {
		expect(groupQaQuestions([])).toEqual([]);
	});
});

describe("ANSWERS_NOT_TAKEN (F18, api-slot slice)", () => {
	// Looked up at run time so that, before it exists, this test fails on the
	// missing sentence instead of the whole file failing to compile.
	const exported = (module: object, name: string): unknown => (module as Record<string, unknown>)[name];

	it("is the 400 sentence of answering a Q&A slot, from the Q&A module and the package's entry", async () => {
		const qaModule = await import("../../src/qa.js");
		const entry = await import("../../src/index.js");

		expect(exported(qaModule, "ANSWERS_NOT_TAKEN")).toBe("This question takes questions, not answers.");
		expect(exported(entry, "ANSWERS_NOT_TAKEN")).toBe("This question takes questions, not answers.");
	});
});
