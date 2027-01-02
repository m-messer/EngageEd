import { describe, expect, it } from "vitest";
import {
	closeQuestionRequestSchema,
	INVALID_SESSION_HISTORY_CURSOR,
	questionResultsResponseSchema,
	SESSION_HISTORY_CURSOR_MAX_LENGTH,
	SESSION_HISTORY_PAGE_SIZE,
	sessionHistoryQuerySchema,
	sessionHistoryResponseSchema,
	sessionInstructorRoom,
	sessionPinsResponseSchema,
	sessionQuestionsResponseSchema,
	sessionRoom,
	sessionResponseSchema,
	sessionSchema,
	sessionStateSchema,
	setAnswerRevealedRequestSchema,
	watchSessionAckSchema,
} from "../../src/sessions.js";
import { QA_PER_MINUTE_DEFAULT, QA_PER_MINUTE_MAX, QA_PER_MINUTE_MIN } from "../../src/qa.js";

const SESSION_ID = "6f1c2a7e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const QUESTION_ID = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

describe("session rooms", () => {
	it("names the shared and the instructor room by the lower-case id", () => {
		expect(sessionRoom(SESSION_ID.toUpperCase())).toBe(`session:${SESSION_ID}`);
		expect(sessionInstructorRoom(SESSION_ID.toUpperCase())).toBe(`session:${SESSION_ID}:instructor`);
	});
});

describe("questionResultsResponseSchema", () => {
	const results = {
		sessionId: SESSION_ID,
		questionId: QUESTION_ID,
		version: 1,
		responseCount: 0,
		type: "io.github.m-messer.engageed.mcq",
		options: [],
	};
	const question = {
		id: QUESTION_ID,
		collectionId: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
		position: 0,
		prompt: "Which?",
		explanation: "",
		revealOnClose: false,
		type: "io.github.m-messer.engageed.mcq",
		content: {
			allowMultiple: false,
			options: [
				{ id: "3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f", text: "A", correct: true },
				{ id: "4d5e6f7a-8b9c-4d0e-9f2a-3b4c5d6e7f8a", text: "B", correct: false },
			],
		},
		hasResponses: false,
		inUse: false,
		createdAt: "2026-11-22T10:00:00.000Z",
		updatedAt: "2026-11-22T10:00:00.000Z",
	};

	it("wraps one question's results with the question as the session showed it", () => {
		expect(questionResultsResponseSchema.parse({ results, question })).toEqual({ results, question });
		expect(questionResultsResponseSchema.safeParse({ results: { ...results, responseCount: -1 }, question }).success).toBe(false);
	});

	it("requires the question, so results are never drawn against another version's options", () => {
		expect(questionResultsResponseSchema.safeParse({ results }).success).toBe(false);
	});
});

describe("sessionPinsResponseSchema", () => {
	const pin = { questionId: QUESTION_ID, editedSincePinned: true, answeredInSession: false };

	it("lists the pinned questions with whether each was edited since and answered in the session", () => {
		expect(sessionPinsResponseSchema.parse({ pins: [pin] })).toEqual({ pins: [pin] });
		expect(sessionPinsResponseSchema.parse({ pins: [] })).toEqual({ pins: [] });
	});

	it("requires a UUID question id and both flags as booleans", () => {
		expect(sessionPinsResponseSchema.safeParse({ pins: [{ ...pin, questionId: "not-a-uuid" }] }).success).toBe(false);
		expect(sessionPinsResponseSchema.safeParse({ pins: [{ ...pin, editedSincePinned: "yes" }] }).success).toBe(false);
		expect(sessionPinsResponseSchema.safeParse({ pins: [{ questionId: QUESTION_ID, editedSincePinned: false }] }).success).toBe(false);
		expect(sessionPinsResponseSchema.safeParse({ pins: [{ questionId: QUESTION_ID, answeredInSession: false }] }).success).toBe(false);
	});

	it("requires the pins array", () => {
		expect(sessionPinsResponseSchema.safeParse({}).success).toBe(false);
		expect(sessionPinsResponseSchema.safeParse({ pins: pin }).success).toBe(false);
	});
});

describe("closeQuestionRequestSchema", () => {
	it("names the question to close by its lower-case id", () => {
		expect(closeQuestionRequestSchema.parse({ questionId: QUESTION_ID.toUpperCase() })).toEqual({ questionId: QUESTION_ID });
	});

	it("requires a UUID question id and nothing else", () => {
		expect(closeQuestionRequestSchema.safeParse({}).success).toBe(false);
		expect(closeQuestionRequestSchema.safeParse({ questionId: "not-a-uuid" }).success).toBe(false);
		expect(closeQuestionRequestSchema.safeParse({ questionId: QUESTION_ID, revealed: true }).success).toBe(false);
	});
});

describe("setAnswerRevealedRequestSchema", () => {
	it("names the question by its lower-case id and says whether its answer is revealed", () => {
		expect(setAnswerRevealedRequestSchema.parse({ questionId: QUESTION_ID.toUpperCase(), revealed: true })).toEqual({
			questionId: QUESTION_ID,
			revealed: true,
		});
	});

	it("requires a UUID question id and the revealed flag", () => {
		expect(setAnswerRevealedRequestSchema.safeParse({ revealed: true }).success).toBe(false);
		expect(setAnswerRevealedRequestSchema.safeParse({ questionId: "not-a-uuid", revealed: true }).success).toBe(false);
		expect(setAnswerRevealedRequestSchema.safeParse({ questionId: QUESTION_ID }).success).toBe(false);
	});
});

/*
 * F19, slice results-shown (ADR-017): whether the session's projectors show
 * the class's results travels in the session and in its state, which
 * students watch too, as it is not something a student must not know.
 */
describe("resultsShown on the session and its state", () => {
	const session = {
		id: SESSION_ID,
		collectionId: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
		collectionTitle: "Week 6",
		joinCode: "ABCDEF",
		status: "live",
		currentQuestionId: QUESTION_ID,
		questionPhase: "open",
		answerRevealed: false,
		resultsShown: true,
		startedAt: "2026-12-30T10:00:00.000Z",
		endedAt: null,
		updatedAt: "2026-12-30T10:01:00.000Z",
		qa: { enabled: false, perMinute: 5 },
	};
	const state = {
		sessionId: SESSION_ID,
		status: "live",
		currentQuestionId: QUESTION_ID,
		questionPhase: "open",
		answerRevealed: false,
		resultsShown: true,
		updatedAt: "2026-12-30T10:01:00.000Z",
		qa: { open: false, slot: false, perMinute: 5 },
	};

	it("carries resultsShown on a session and a session's state, as given", () => {
		expect(sessionSchema.strict().parse(session)).toEqual(session);
		expect(sessionStateSchema.strict().parse(state)).toEqual(state);
		expect(watchSessionAckSchema.parse({ ok: true, state })).toEqual({ ok: true, state });
	});

	it("requires resultsShown as a boolean on both", () => {
		const { resultsShown: _sessionFlag, ...sessionWithout } = session;
		const { resultsShown: _stateFlag, ...stateWithout } = state;
		expect(sessionSchema.safeParse(sessionWithout).success).toBe(false);
		expect(sessionStateSchema.safeParse(stateWithout).success).toBe(false);
		for (const value of ["true", 1, null]) {
			expect(sessionSchema.safeParse({ ...session, resultsShown: value }).success).toBe(false);
			expect(sessionStateSchema.safeParse({ ...state, resultsShown: value }).success).toBe(false);
		}
	});
});

/*
 * F14, slice retire-unions (M2): the results route's body is an envelope
 * (ADR-015), so it carries a question and its results of a type no union
 * lists, here one no plugin provides, each type's part as the server gave it.
 */
describe("questionResultsResponseSchema, for any type (M2)", () => {
	const TYPE = "org.example.hologram";
	const results = { sessionId: SESSION_ID, questionId: QUESTION_ID, version: 3, responseCount: 2, type: TYPE, angles: [40, 42] };
	const question = {
		id: QUESTION_ID,
		collectionId: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
		position: 0,
		prompt: "Which way does it face?",
		explanation: "",
		revealOnClose: false,
		type: TYPE,
		content: { frames: 3, axis: "z" },
		hasResponses: true,
		inUse: true,
		createdAt: "2026-12-21T10:00:00.000Z",
		updatedAt: "2026-12-21T10:00:00.000Z",
	};

	it("carries results and the question of any type, as given", () => {
		expect(questionResultsResponseSchema.parse({ results, question })).toEqual({ results, question });
	});

	it("still requires what core owns of both", () => {
		const { responseCount: _, ...withoutCount } = results;
		const { prompt: __, ...withoutPrompt } = question;

		expect(questionResultsResponseSchema.safeParse({ results: withoutCount, question }).success).toBe(false);
		expect(questionResultsResponseSchema.safeParse({ results: { ...results, type: "" }, question }).success).toBe(false);
		expect(questionResultsResponseSchema.safeParse({ results, question: withoutPrompt }).success).toBe(false);
	});
});

describe("sessionHistoryQuerySchema", () => {
	it("takes no cursor for the first page, or the cursor a page gave", () => {
		expect(sessionHistoryQuerySchema.parse({})).toEqual({});
		expect(sessionHistoryQuerySchema.parse({ cursor: "abc" })).toEqual({ cursor: "abc" });
	});

	it("refuses an empty or over-long cursor with the sentence a client can show", () => {
		for (const cursor of ["", "x".repeat(SESSION_HISTORY_CURSOR_MAX_LENGTH + 1)]) {
			const parsed = sessionHistoryQuerySchema.safeParse({ cursor });
			expect(parsed.success).toBe(false);
			expect(parsed.error?.issues[0]?.message).toBe(INVALID_SESSION_HISTORY_CURSOR);
		}
	});

	it("refuses any other query parameter, and a cursor given twice", () => {
		expect(sessionHistoryQuerySchema.safeParse({ page: "2" }).success).toBe(false);
		expect(sessionHistoryQuerySchema.safeParse({ cursor: ["a", "b"] }).success).toBe(false);
	});
});

describe("sessionHistoryResponseSchema", () => {
	const ended = {
		id: SESSION_ID,
		status: "ended",
		startedAt: "2026-12-01T10:00:00.000Z",
		endedAt: "2026-12-01T11:00:00.000Z",
		participantCount: 42,
		shownQuestionCount: 5,
	};
	const live = { ...ended, id: "7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5e", status: "live", endedAt: null };

	it("lists live and ended sessions with their counts, and the next page's cursor or null", () => {
		const body = { sessions: [live, ended], nextCursor: "next" };
		expect(sessionHistoryResponseSchema.parse(body)).toEqual(body);
		expect(sessionHistoryResponseSchema.parse({ sessions: [], nextCursor: null })).toEqual({ sessions: [], nextCursor: null });
	});

	it("holds at most one page of sessions", () => {
		const page = Array.from({ length: SESSION_HISTORY_PAGE_SIZE + 1 }, () => ended);
		expect(sessionHistoryResponseSchema.safeParse({ sessions: page, nextCursor: null }).success).toBe(false);
	});

	it("refuses negative or fractional counts, an unknown status and a missing cursor field", () => {
		expect(sessionHistoryResponseSchema.safeParse({ sessions: [{ ...ended, participantCount: -1 }], nextCursor: null }).success).toBe(false);
		expect(sessionHistoryResponseSchema.safeParse({ sessions: [{ ...ended, shownQuestionCount: 1.5 }], nextCursor: null }).success).toBe(false);
		expect(sessionHistoryResponseSchema.safeParse({ sessions: [{ ...ended, status: "draft" }], nextCursor: null }).success).toBe(false);
		expect(sessionHistoryResponseSchema.safeParse({ sessions: [ended] }).success).toBe(false);
	});
});

describe("sessionQuestionsResponseSchema", () => {
	const question = {
		id: QUESTION_ID,
		collectionId: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
		position: 0,
		prompt: "Which?",
		explanation: "",
		revealOnClose: false,
		type: "io.github.m-messer.engageed.mcq",
		content: { allowMultiple: false, options: [] },
		hasResponses: true,
		inUse: false,
		createdAt: "2026-11-22T10:00:00.000Z",
		updatedAt: "2026-11-22T10:00:00.000Z",
	};

	it("lists each shown question as the session showed it, whether it was deleted since, and its answer count", () => {
		const body = {
			questions: [
				{ question, unreadable: false, deleted: false, responseCount: 3, shownOrder: 1, positionWhenShown: 2 },
				{ question: { ...question, needsNewerPlugin: true }, unreadable: false, deleted: true, responseCount: 0, shownOrder: 2, positionWhenShown: 0 },
				{ question: { ...question, content: null }, unreadable: true, deleted: false, responseCount: 1, shownOrder: 3, positionWhenShown: 1 },
			],
		};
		expect(sessionQuestionsResponseSchema.parse(body)).toEqual(body);
		expect(sessionQuestionsResponseSchema.parse({ questions: [] })).toEqual({ questions: [] });
	});

	it("requires the deleted and unreadable flags and a whole, non-negative answer count", () => {
		const entry = { question, unreadable: false, deleted: false, responseCount: 0, shownOrder: 1, positionWhenShown: 0 };
		const { deleted: _deleted, ...withoutDeleted } = entry;
		const { unreadable: _unreadable, ...withoutUnreadable } = entry;
		const { responseCount: _responseCount, ...withoutCount } = entry;
		expect(sessionQuestionsResponseSchema.safeParse({ questions: [withoutDeleted] }).success).toBe(false);
		expect(sessionQuestionsResponseSchema.safeParse({ questions: [withoutUnreadable] }).success).toBe(false);
		expect(sessionQuestionsResponseSchema.safeParse({ questions: [withoutCount] }).success).toBe(false);
		expect(sessionQuestionsResponseSchema.safeParse({ questions: [{ ...entry, responseCount: -1 }] }).success).toBe(false);
	});

	it("requires the order the session showed it in, from 1, and its place in the collection then, from 0", () => {
		const entry = { question, unreadable: false, deleted: false, responseCount: 0, shownOrder: 1, positionWhenShown: 0 };
		const { shownOrder: _shownOrder, ...withoutShownOrder } = entry;
		const { positionWhenShown: _positionWhenShown, ...withoutPosition } = entry;
		expect(sessionQuestionsResponseSchema.safeParse({ questions: [withoutShownOrder] }).success).toBe(false);
		expect(sessionQuestionsResponseSchema.safeParse({ questions: [withoutPosition] }).success).toBe(false);
		expect(sessionQuestionsResponseSchema.safeParse({ questions: [{ ...entry, shownOrder: 0 }] }).success).toBe(false);
		expect(sessionQuestionsResponseSchema.safeParse({ questions: [{ ...entry, positionWhenShown: -1 }] }).success).toBe(false);
		expect(sessionQuestionsResponseSchema.safeParse({ questions: [{ ...entry, shownOrder: 1.5 }] }).success).toBe(false);
	});
});

/*
 * F18, slice api-settings: the instructor's session carries its Q&A settings
 * and every session:state carries the Q&A state everyone watching is told.
 * In this slice `qa.open` is true while Q&A is switched on and the session is
 * live, and `qa.slot` is always false, since Q&A slots arrive in a later slice;
 * these tests check only the shape the schemas require.
 */
describe("sessionSchema's Q&A settings (F18)", () => {
	const session = {
		id: SESSION_ID,
		collectionId: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
		collectionTitle: "Week 3",
		joinCode: "ABC234",
		status: "live",
		currentQuestionId: null,
		questionPhase: null,
		answerRevealed: false,
		resultsShown: false,
		startedAt: "2027-01-01T10:00:00.000Z",
		endedAt: null,
		updatedAt: "2027-01-01T10:00:00.000Z",
	};

	it("carries qa with whether Q&A is on and the questions a student may ask a minute", () => {
		const withQa = { ...session, qa: { enabled: true, perMinute: 12 } };
		expect(sessionSchema.parse(withQa)).toEqual(withQa);
		expect(sessionResponseSchema.parse({ session: withQa })).toEqual({ session: withQa });
		const defaults = { ...session, qa: { enabled: false, perMinute: QA_PER_MINUTE_DEFAULT } };
		expect(sessionSchema.parse(defaults)).toEqual(defaults);
	});

	it("requires qa, so an instructor's page always knows the switch and the limit", () => {
		expect(sessionSchema.safeParse(session).success).toBe(false);
		expect(sessionResponseSchema.safeParse({ session }).success).toBe(false);
	});

	it("takes a limit from 1 to 30 only, whole, and a boolean switch", () => {
		for (const perMinute of [QA_PER_MINUTE_MIN, QA_PER_MINUTE_MAX]) {
			expect(sessionSchema.safeParse({ ...session, qa: { enabled: false, perMinute } }).success, String(perMinute)).toBe(true);
		}
		for (const perMinute of [0, 31, 2.5, "5", null]) {
			expect(sessionSchema.safeParse({ ...session, qa: { enabled: false, perMinute } }).success, String(perMinute)).toBe(false);
		}
		expect(sessionSchema.safeParse({ ...session, qa: { enabled: "true", perMinute: 5 } }).success).toBe(false);
		expect(sessionSchema.safeParse({ ...session, qa: { perMinute: 5 } }).success).toBe(false);
		expect(sessionSchema.safeParse({ ...session, qa: { enabled: true } }).success).toBe(false);
	});

	it("stays strict: an extra field beside qa is refused by the strict form", () => {
		expect(sessionSchema.strict().safeParse({ ...session, qa: { enabled: true, perMinute: 5 } }).success).toBe(true);
		expect(sessionSchema.strict().safeParse({ ...session, qa: { enabled: true, perMinute: 5 }, qaEnabled: true }).success).toBe(false);
	});
});

describe("sessionStateSchema's Q&A state (F18)", () => {
	const state = {
		sessionId: SESSION_ID,
		status: "live",
		currentQuestionId: null,
		questionPhase: null,
		answerRevealed: false,
		resultsShown: false,
		updatedAt: "2027-01-01T10:00:00.000Z",
	};

	it("carries qa with whether a student may ask, whether a Q&A slot is on screen, and the limit", () => {
		const open = { ...state, qa: { open: true, slot: false, perMinute: 5 } };
		expect(sessionStateSchema.strict().parse(open)).toEqual(open);
		const ended = { ...state, status: "ended", qa: { open: false, slot: false, perMinute: 30 } };
		expect(sessionStateSchema.strict().parse(ended)).toEqual(ended);
	});

	it("requires qa, with all three fields", () => {
		expect(sessionStateSchema.safeParse(state).success).toBe(false);
		expect(sessionStateSchema.safeParse({ ...state, qa: { open: true, perMinute: 5 } }).success).toBe(false);
		expect(sessionStateSchema.safeParse({ ...state, qa: { slot: false, perMinute: 5 } }).success).toBe(false);
		expect(sessionStateSchema.safeParse({ ...state, qa: { open: true, slot: false } }).success).toBe(false);
		expect(sessionStateSchema.safeParse({ ...state, qa: { open: true, slot: false, perMinute: 0 } }).success).toBe(false);
		expect(sessionStateSchema.safeParse({ ...state, qa: { open: true, slot: false, perMinute: 31 } }).success).toBe(false);
	});

	it("never carries the instructor's settings in their place", () => {
		expect(sessionStateSchema.safeParse({ ...state, qa: { enabled: true, perMinute: 5 } }).success).toBe(false);
	});

	it("reaches the acks of session:watch and student:watch, which carry a state", () => {
		const open = { ...state, qa: { open: true, slot: false, perMinute: 5 } };
		expect(watchSessionAckSchema.parse({ ok: true, state: open })).toEqual({ ok: true, state: open });
		expect(watchSessionAckSchema.safeParse({ ok: true, state }).success).toBe(false);
	});
});
