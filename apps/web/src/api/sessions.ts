/**
 * api/sessions.ts
 *
 * Live sessions of the instructor's collections. Like the other API modules,
 * each call needs the session cookie, sends JSON (`{}` when there is nothing
 * to say) and parses the response with the shared schemas. Failures reject
 * with the axios error; use `errorStatus` and `errorMessage` from `./client`.
 * Live updates come over Socket.IO instead: see `@/realtime/sessionSocket`.
 */

import { type CloseQuestionRequest, type PresenterScreen, presenterScreenResponseSchema, type QaQuestion, type QuestionResultsResponse, questionResultsResponseSchema, type Session, type SessionHistoryResponse, sessionHistoryResponseSchema, type SessionPin, sessionPinsResponseSchema, type SessionQuestion, sessionQuestionsResponseSchema, sessionQaResponseSchema, sessionResponseSchema, type SetAnswerRevealedRequest, type SetCurrentQuestionRequest, type SetResultsShownRequest, type SetSessionQaRequest } from "@engageed/shared";
import axios from "axios";
import { JSON_READ, JSON_REQUEST } from "./client";
import { collectionUrl } from "./collections";
import { loadTypesOf, parseQuestion, parseResults } from "./envelopes";

/** `/api/sessions/:sessionId`. */
export function sessionUrl(sessionId: string): string {
	return `/api/sessions/${encodeURIComponent(sessionId)}`;
}

/**
 * `POST /api/collections/:collectionId/sessions`: the new session (201), or
 * the collection's live one (200). 409 when the collection has no questions.
 */
export async function startSession(collectionId: string): Promise<Session> {
	const response = await axios.post(`${collectionUrl(collectionId)}/sessions`, {}, JSON_REQUEST);
	return sessionResponseSchema.parse(response.data).session;
}

/**
 * `GET /api/collections/:collectionId/sessions`: one page of the collection's
 * sessions, newest first. Pass the previous page's `nextCursor` as it came for
 * the next page. 400 for a cursor the API did not give, 404 for a collection
 * that does not exist or is not the instructor's.
 */
export async function listSessionHistory(collectionId: string, cursor?: string): Promise<SessionHistoryResponse> {
	const response = await axios.get(`${collectionUrl(collectionId)}/sessions`, { ...JSON_READ, params: cursor === undefined ? undefined : { cursor } });
	return sessionHistoryResponseSchema.parse(response.data);
}

/** `GET /api/sessions/:sessionId`. 404 for a session that does not exist or is not the instructor's. */
export async function getSession(sessionId: string): Promise<Session> {
	const response = await axios.get(sessionUrl(sessionId), JSON_READ);
	return sessionResponseSchema.parse(response.data).session;
}

/**
 * `PUT …/current-question`: puts the question on screen open, in place of
 * whichever was there, or clears the screen with null. 409 once the session
 * has ended.
 */
export async function setCurrentQuestion(sessionId: string, questionId: string | null): Promise<Session> {
	const body: SetCurrentQuestionRequest = { questionId };
	const response = await axios.put(`${sessionUrl(sessionId)}/current-question`, body, JSON_REQUEST);
	return sessionResponseSchema.parse(response.data).session;
}

/**
 * `POST …/close-question`: closes the open question and keeps it on screen
 * (ADR-011), revealing its answer at once when the question reveals on
 * close. Name the question on screen: 409 when it is not that one, when no
 * question is open or when the session has ended.
 */
export async function closeQuestion(sessionId: string, questionId: string): Promise<Session> {
	const body: CloseQuestionRequest = { questionId };
	const response = await axios.post(`${sessionUrl(sessionId)}/close-question`, body, JSON_REQUEST);
	return sessionResponseSchema.parse(response.data).session;
}

/**
 * `PUT …/answer-revealed`: reveals or hides the answer of the closed
 * question. Name the question on screen: 409 unless that question is on
 * screen closed in a live session.
 */
export async function setAnswerRevealed(sessionId: string, questionId: string, revealed: boolean): Promise<Session> {
	const body: SetAnswerRevealedRequest = { questionId, revealed };
	const response = await axios.put(`${sessionUrl(sessionId)}/answer-revealed`, body, JSON_REQUEST);
	return sessionResponseSchema.parse(response.data).session;
}

/** `PUT …/results-shown`: shows or hides the results of the question on screen on the projector (F19). A 409 means that question is no longer on screen. */
export async function setResultsShown(sessionId: string, questionId: string, shown: boolean): Promise<Session> {
	const body: SetResultsShownRequest = { questionId, shown };
	const response = await axios.put(`${sessionUrl(sessionId)}/results-shown`, body, JSON_REQUEST);
	return sessionResponseSchema.parse(response.data).session;
}

/** `POST …/end`: ends the session and clears its question off screen. Ending it again changes nothing. */
export async function endSession(sessionId: string): Promise<Session> {
	const response = await axios.post(`${sessionUrl(sessionId)}/end`, {}, JSON_REQUEST);
	return sessionResponseSchema.parse(response.data).session;
}

/**
 * `PUT …/qa`: switches the session's Q&A on or off and sets how many
 * questions a student may ask a minute, both at once (F18). 409 once the
 * session has ended.
 */
export async function setSessionQa(sessionId: string, settings: SetSessionQaRequest): Promise<Session> {
	const body: SetSessionQaRequest = { enabled: settings.enabled, perMinute: settings.perMinute };
	const response = await axios.put(`${sessionUrl(sessionId)}/qa`, body, JSON_REQUEST);
	return sessionResponseSchema.parse(response.data).session;
}

/**
 * `GET …/qa`: every audience question of the session not withdrawn, oldest
 * first, live or ended, each with the Q&A slot it was asked in, if any. 404
 * for a session that does not exist or is not the instructor's.
 */
export async function listSessionQa(sessionId: string): Promise<QaQuestion[]> {
	const response = await axios.get(`${sessionUrl(sessionId)}/qa`, JSON_READ);
	return sessionQaResponseSchema.parse(response.data).questions;
}

/**
 * `GET …/questions/:questionId/results`: the instructor's tally of one
 * question in the session, open or closed, with the question as that session
 * showed it (ADR-010), which may differ from the question as it is now. Keep
 * whichever of these tallies and the `session:results` pushes has the highest
 * `version`; the pushes carry no question. The body is parsed with the
 * shared response schema, then each part by its installed type.
 */
export async function getQuestionResults(sessionId: string, questionId: string): Promise<QuestionResultsResponse> {
	const response = await axios.get(`${sessionUrl(sessionId)}/questions/${encodeURIComponent(questionId)}/results`, JSON_READ);
	const body = questionResultsResponseSchema.parse(response.data);
	await loadTypesOf(body.results, body.question);
	return { results: parseResults(body.results), question: parseQuestion(body.question) };
}

/**
 * `GET …/pins`: each question the session has pinned a version of, with
 * whether it has been edited since and whether anyone in the session answered it.
 */
export async function getSessionPins(sessionId: string): Promise<SessionPin[]> {
	const response = await axios.get(`${sessionUrl(sessionId)}/pins`, JSON_READ);
	return sessionPinsResponseSchema.parse(response.data).pins;
}

/**
 * `GET …/questions`: each question the session showed, in the order it first
 * showed them (`shownOrder`; a client sorts by `positionWhenShown` for the
 * collection's order), as it showed them, with whether it has since been deleted from
 * the collection and how many students answered it. Kept as given, so a type
 * this app lacks or content that needs a newer plugin stays for the page to
 * say so. 404 for a session that does not exist or is not the instructor's.
 */
export async function listSessionQuestions(sessionId: string): Promise<SessionQuestion[]> {
	const response = await axios.get(`${sessionUrl(sessionId)}/questions`, JSON_READ);
	return sessionQuestionsResponseSchema.parse(response.data).questions;
}

/**
 * `GET …/screen`: what the session's projector shows now (ADR-017). The
 * types' own parts are left for the projector to parse once each type has
 * loaded. 404 for a session that does not exist or is not the instructor's.
 */
export async function getSessionScreen(sessionId: string): Promise<PresenterScreen> {
	const response = await axios.get(`${sessionUrl(sessionId)}/screen`, JSON_READ);
	return presenterScreenResponseSchema.parse(response.data).screen;
}

/**
 * Whether a session or state stamped `updatedAt` is newer than one stamped
 * `than` (null: nothing held yet). Every change moves `updatedAt` forward, so
 * a client keeps the newest and drops anything older; an equal stamp is the
 * same change again. Compared as instants: the strings need not sort.
 */
export function isNewer(updatedAt: string, than: string | null): boolean {
	return than === null || Date.parse(updatedAt) > Date.parse(than);
}
