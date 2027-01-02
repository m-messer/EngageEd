import { describe, expect, it } from "vitest";
import {
	createPresenterCodeRequestSchema,
	disconnectPresentersRequestSchema,
	formatPresenterCode,
	INVALID_PRESENTER_CODE,
	PRESENTER_CODE_LENGTH,
	PRESENTER_CODE_MALFORMED,
	PRESENTER_CODE_REQUIRED,
	presenterCodeResponseSchema,
	presenterCodeSchema,
	presenterCountResponseSchema,
	presenterScreenResponseSchema,
	presenterScreenSchema,
	presenterWatchAckSchema,
	pairPresenterRequestSchema,
	responseCountUpdateSchema,
	sessionPresenterRoom,
} from "../../src/presenters.js";
import { setResultsShownRequestSchema } from "../../src/sessions.js";

const SESSION_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const QUESTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const TYPE = "org.example.hologram";
const NOW = "2026-12-30T10:00:00.000Z";

const fullQuestion = {
	id: QUESTION_ID,
	collectionId: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
	position: 2,
	prompt: "Which way does it face?",
	explanation: "",
	revealOnClose: false,
	type: TYPE,
	content: { frames: 3, axis: "z", answer: "north" },
	hasResponses: true,
	inUse: true,
	createdAt: NOW,
	updatedAt: NOW,
};
const studentQuestion = { id: QUESTION_ID, prompt: "Which way does it face?", type: TYPE, content: { frames: 3 } };
const results = { sessionId: SESSION_ID, questionId: QUESTION_ID, version: 4, responseCount: 7, type: TYPE, angles: [40, 42] };

const onScreen = {
	id: QUESTION_ID,
	number: 3,
	phase: "open",
	answerRevealed: false,
	resultsShown: false,
	responseCount: 7,
	view: { kind: "student", question: studentQuestion },
	results: null,
};

const screen = {
	sessionId: SESSION_ID,
	status: "live",
	joinCode: "ABC234",
	collectionTitle: "Thermodynamics",
	updatedAt: NOW,
	question: onScreen,
};

describe("sessionPresenterRoom", () => {
	it("names the presenter room by the lower-case id, apart from the shared and the instructor room", () => {
		expect(sessionPresenterRoom(SESSION_ID.toUpperCase())).toBe(`session:${SESSION_ID}:presenter`);
	});
});

describe("presenterCodeSchema", () => {
	it("takes a code as typed, with or without the dash, in any case and with spaces around", () => {
		expect(presenterCodeSchema.parse("K7P4-QXM2")).toBe("K7P4QXM2");
		expect(presenterCodeSchema.parse(" k7p4qxm2 ")).toBe("K7P4QXM2");
		expect(presenterCodeSchema.parse("k7p4 qxm2")).toBe("K7P4QXM2");
	});

	it("refuses an empty code with its own sentence", () => {
		const result = presenterCodeSchema.safeParse("  ");
		expect(result.success).toBe(false);
		expect(result.error?.issues[0]?.message).toBe(PRESENTER_CODE_REQUIRED);
		expect(presenterCodeSchema.safeParse(undefined).error?.issues[0]?.message).toBe(PRESENTER_CODE_REQUIRED);
	});

	it(`refuses a code that is not ${PRESENTER_CODE_LENGTH} of the join code's letters and digits`, () => {
		for (const code of ["K7P4QXM", "K7P4QXM22", "K7P4QXM0", "K7P4QXMI", "K7P4QXM!", "K7P4_QXM2"]) {
			const result = presenterCodeSchema.safeParse(code);
			expect(result.success, code).toBe(false);
			expect(result.error?.issues[0]?.message, code).toBe(PRESENTER_CODE_MALFORMED);
		}
	});

	it("formats a code in two groups of four for the instructor's screen", () => {
		expect(formatPresenterCode("K7P4QXM2")).toBe("K7P4-QXM2");
	});

	it("has a sentence for a code that is wrong, used or expired, which never says which", () => {
		for (const word of ["expired", "used", "wrong"]) {
			expect(INVALID_PRESENTER_CODE.toLowerCase()).not.toContain(word);
		}
	});
});

describe("pairing requests and responses", () => {
	it("pairs with a code and nothing else", () => {
		expect(pairPresenterRequestSchema.parse({ code: "k7p4-qxm2" })).toEqual({ code: "K7P4QXM2" });
		expect(pairPresenterRequestSchema.safeParse({}).success).toBe(false);
		expect(pairPresenterRequestSchema.safeParse({ code: "K7P4QXM2", sessionId: SESSION_ID }).success).toBe(false);
	});

	it("creates a code and disconnects projectors with an empty body", () => {
		expect(createPresenterCodeRequestSchema.parse({})).toEqual({});
		expect(createPresenterCodeRequestSchema.safeParse({ sessionId: SESSION_ID }).success).toBe(false);
		expect(disconnectPresentersRequestSchema.parse({})).toEqual({});
		expect(disconnectPresentersRequestSchema.safeParse({ all: true }).success).toBe(false);
	});

	it("answers a new code unformatted, with when it expires", () => {
		expect(presenterCodeResponseSchema.parse({ code: "K7P4QXM2", expiresAt: NOW })).toEqual({ code: "K7P4QXM2", expiresAt: NOW });
		expect(presenterCodeResponseSchema.safeParse({ code: "K7P4-QXM2", expiresAt: NOW }).success).toBe(false);
		expect(presenterCodeResponseSchema.safeParse({ code: "K7P4QXM2" }).success).toBe(false);
	});

	it("counts the paired projectors", () => {
		expect(presenterCountResponseSchema.parse({ count: 2 })).toEqual({ count: 2 });
		expect(presenterCountResponseSchema.safeParse({ count: -1 }).success).toBe(false);
		expect(presenterCountResponseSchema.safeParse({ count: 1.5 }).success).toBe(false);
	});
});

describe("setResultsShownRequestSchema", () => {
	it("names the question by its lower-case id and says whether its results are shown", () => {
		expect(setResultsShownRequestSchema.parse({ questionId: QUESTION_ID.toUpperCase(), shown: true })).toEqual({
			questionId: QUESTION_ID,
			shown: true,
		});
	});

	it("requires a UUID question id and the shown flag", () => {
		expect(setResultsShownRequestSchema.safeParse({ shown: true }).success).toBe(false);
		expect(setResultsShownRequestSchema.safeParse({ questionId: "not-a-uuid", shown: true }).success).toBe(false);
		expect(setResultsShownRequestSchema.safeParse({ questionId: QUESTION_ID }).success).toBe(false);
		expect(setResultsShownRequestSchema.safeParse({ questionId: QUESTION_ID, shown: "yes" }).success).toBe(false);
	});
});

describe("presenterScreenSchema", () => {
	const parses = (value: unknown) => presenterScreenSchema.safeParse(value).success;
	const withQuestion = (question: Record<string, unknown>) => ({ ...screen, question: { ...onScreen, ...question } });

	it("carries the join screen when no question is on screen", () => {
		const joinScreen = { ...screen, question: null };
		expect(presenterScreenSchema.parse(joinScreen)).toEqual(joinScreen);
		expect(presenterScreenResponseSchema.parse({ screen: joinScreen })).toEqual({ screen: joinScreen });
	});

	it("carries a question as students see it while its results are hidden and its answer is not revealed", () => {
		expect(presenterScreenSchema.parse(screen)).toEqual(screen);
		expect(parses(withQuestion({ phase: "closed" }))).toBe(true);
	});

	it("carries the question as the session showed it, with its results, once they are shown", () => {
		expect(parses(withQuestion({ resultsShown: true, view: { kind: "full", question: fullQuestion }, results }))).toBe(true);
	});

	it("carries the question as the session showed it, with its explanation, once the answer is revealed", () => {
		const revealed = { ...fullQuestion, explanation: "It faces the light." };
		expect(parses(withQuestion({ phase: "closed", answerRevealed: true, view: { kind: "full", question: revealed } }))).toBe(true);
		expect(
			parses(withQuestion({ phase: "closed", answerRevealed: true, resultsShown: true, view: { kind: "full", question: revealed }, results })),
		).toBe(true);
	});

	it("never carries the whole question before its results are shown or its answer revealed", () => {
		expect(parses(withQuestion({ view: { kind: "full", question: fullQuestion } }))).toBe(false);
	});

	it("never carries the question as students see it once its results are shown or its answer revealed", () => {
		expect(parses(withQuestion({ resultsShown: true, results }))).toBe(false);
		expect(parses(withQuestion({ phase: "closed", answerRevealed: true }))).toBe(false);
	});

	it("never carries the explanation before the answer is revealed", () => {
		const explained = { ...fullQuestion, explanation: "It faces the light." };
		expect(parses(withQuestion({ resultsShown: true, view: { kind: "full", question: explained }, results }))).toBe(false);
	});

	it("carries results only while they are shown, and only the question's own", () => {
		expect(parses(withQuestion({ results }))).toBe(false);
		expect(
			parses(
				withQuestion({
					resultsShown: true,
					view: { kind: "full", question: fullQuestion },
					results: { ...results, questionId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d" },
				}),
			),
		).toBe(false);
	});

	it("reveals an answer only while its question is closed", () => {
		expect(parses(withQuestion({ answerRevealed: true, view: { kind: "full", question: fullQuestion } }))).toBe(false);
	});

	it("carries the question its view is of, never another", () => {
		const other = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
		expect(parses(withQuestion({ view: { kind: "student", question: { ...studentQuestion, id: other } } }))).toBe(false);
		expect(parses(withQuestion({ resultsShown: true, view: { kind: "full", question: { ...fullQuestion, id: other } }, results }))).toBe(false);
	});

	it("says why a question cannot be shown, with its prompt and no content or results", () => {
		for (const reason of ["notInstalled", "needsNewerPlugin", "unreadable"]) {
			expect(parses(withQuestion({ view: { kind: "unavailable", reason, prompt: "Which way does it face?" } })), reason).toBe(true);
		}
		expect(parses(withQuestion({ view: { kind: "unavailable", reason: "broken", prompt: "Which?" } }))).toBe(false);
		expect(
			parses(withQuestion({ resultsShown: true, view: { kind: "unavailable", reason: "notInstalled", prompt: "Which?" }, results })),
		).toBe(false);
	});

	it("numbers the question from 1 and counts its answers", () => {
		expect(parses(withQuestion({ number: 0 }))).toBe(false);
		expect(parses(withQuestion({ responseCount: -1 }))).toBe(false);
	});

	it("shows no question once the session has ended", () => {
		expect(parses({ ...screen, status: "ended", question: null })).toBe(true);
		expect(parses({ ...screen, status: "ended" })).toBe(false);
	});
});

describe("responseCountUpdateSchema", () => {
	it("carries a question's answer count with the version that orders it beside its results", () => {
		const update = { sessionId: SESSION_ID, questionId: QUESTION_ID, version: 4, responseCount: 7 };
		expect(responseCountUpdateSchema.parse(update)).toEqual(update);
		expect(responseCountUpdateSchema.safeParse({ ...update, responseCount: -1 }).success).toBe(false);
		expect(responseCountUpdateSchema.safeParse({ ...update, angles: [40] }).success).toBe(false);
	});
});

describe("presenterWatchAckSchema", () => {
	it("acks with the screen, or with a sentence", () => {
		expect(presenterWatchAckSchema.parse({ ok: true, screen })).toEqual({ ok: true, screen });
		expect(presenterWatchAckSchema.parse({ ok: false, error: "Not paired." })).toEqual({ ok: false, error: "Not paired." });
		expect(presenterWatchAckSchema.safeParse({ ok: false, error: "" }).success).toBe(false);
		expect(presenterWatchAckSchema.safeParse({ ok: true }).success).toBe(false);
	});
});
