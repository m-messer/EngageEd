/**
 * api/participants.ts
 *
 * The student calls. Students never sign in: joining a live session by its
 * code sets an httpOnly participant cookie (ADR-008), and `me` reads it back,
 * so nothing here sees or stores a token. A 401 from these endpoints means
 * "not joined", never "signed out": the router guard's interceptor ignores
 * them (see `createUnauthorizedHandler`).
 */

import {
	type AnswerEnvelope,
	type JoinSessionRequest,
	type ParticipantSessionResponse,
	participantSessionResponseSchema,
	type PreviewAnswerRequest,
	type PreviewAnswerResponse,
	previewAnswerResponseSchema,
	type QuestionFeedbackEnvelope,
	questionPhaseSchema,
	type QuestionPhase,
	type StudentQuestionEnvelope,
	type SubmitResponseEnvelope,
} from "@engageed/shared";
import axios from "axios";
import { z } from "zod";
import { errorStatus, JSON_READ, JSON_REQUEST } from "./client";
import { parseAnswer, parseFeedback, parseStudentQuestion } from "./envelopes";

export const PARTICIPANTS_URL = "/api/participants";
export const PARTICIPANT_ME_URL = `${PARTICIPANTS_URL}/me`;
export const PARTICIPANT_QUESTION_URL = `${PARTICIPANT_ME_URL}/question`;
export const PARTICIPANT_RESPONSE_URL = `${PARTICIPANT_ME_URL}/response`;
export const PARTICIPANT_PREVIEW_URL = `${PARTICIPANT_ME_URL}/preview`;

/**
 * `POST /api/participants`: joins the live session with that code (201), or
 * renames the participant this browser already is in it (200). 404 for an
 * unknown or ended code, 429 for too many joins.
 */
export async function joinSession(request: JoinSessionRequest): Promise<ParticipantSessionResponse> {
	const response = await axios.post(PARTICIPANTS_URL, request, JSON_REQUEST);
	return participantSessionResponseSchema.parse(response.data);
}

/**
 * `GET /api/participants/me`: who this browser joined as, and that session
 * (ended too), or `null` when the API answers 401. Any other failure rejects.
 */
export async function fetchParticipant(): Promise<ParticipantSessionResponse | null> {
	try {
		const response = await axios.get(PARTICIPANT_ME_URL, JSON_READ);
		return participantSessionResponseSchema.parse(response.data);
	} catch (error) {
		if (errorStatus(error) === 401) {
			return null;
		}
		throw error;
	}
}

/** `GET /api/participants/me/question`'s body, parsed by envelopes (ADR-015): see `currentQuestionResponseSchema`. */
export interface CurrentQuestion {
	question: StudentQuestionEnvelope | null
	phase: QuestionPhase | null
	answer: AnswerEnvelope | null
	feedback: QuestionFeedbackEnvelope | null
}

const currentQuestionBody = z.object({
	question: z.unknown(),
	phase: questionPhaseSchema.nullable(),
	answer: z.unknown(),
	feedback: z.unknown(),
});

/** Parses a value that may be null with `parse`. */
function nullable<Parsed>(parse: (value: unknown) => Parsed, value: unknown): Parsed | null {
	return value === null ? null : parse(value);
}

/**
 * `GET /api/participants/me/question`: the session's open question as a
 * student sees it, and the answer this participant already sent to it. Both
 * are null between questions and once the session has ended. A question of
 * a type this app does not have comes back as its envelope.
 */
export async function currentQuestion(): Promise<CurrentQuestion> {
	const response = await axios.get(PARTICIPANT_QUESTION_URL, JSON_READ);
	const body = currentQuestionBody.parse(response.data);
	return {
		question: nullable(parseStudentQuestion, body.question),
		phase: body.phase,
		answer: nullable(parseAnswer, body.answer),
		feedback: nullable(parseFeedback, body.feedback),
	};
}

/** `PUT /api/participants/me/response`'s body: the answer as stored, and when. See `submitResponseResponseSchema`. */
export interface StoredResponse {
	answer: AnswerEnvelope
	updatedAt: string
}

const storedResponseBody = z.object({ answer: z.unknown(), updatedAt: z.iso.datetime() });

/**
 * `PUT /api/participants/me/response`: answers the open question, replacing
 * any earlier answer. 409 `QUESTION_CLOSED` once it is not open, 400 for an
 * answer it cannot take, 429 for answering too quickly.
 */
export async function submitResponse(request: SubmitResponseEnvelope): Promise<StoredResponse> {
	const response = await axios.put(PARTICIPANT_RESPONSE_URL, request, JSON_REQUEST);
	const body = storedResponseBody.parse(response.data);
	return { answer: parseAnswer(body.answer), updatedAt: body.updatedAt };
}

/**
 * How long the client waits for a reading before it gives up, a little above
 * the API's 5 second checker limit, so a request that gets no reply and no
 * error cannot keep the student from sending.
 */
export const PREVIEW_TIMEOUT_MS = 8000;

/** Whether a failed request was cancelled through its abort signal. */
function isAbort(error: unknown): boolean {
	const failure = error as { code?: unknown, name?: unknown } | null | undefined;
	return failure?.code === "ERR_CANCELED" || failure?.name === "CanceledError";
}

/**
 * `POST /api/participants/me/preview` (ADR-014): how the checker reads the
 * LaTeX typed for the open question. Everything that only means "could not
 * check" (429, 5xx, no response, no reply within `PREVIEW_TIMEOUT_MS`, a body
 * that is not a reading) resolves to
 * `unchecked`, so the student can still send. An abort, and 400, 401 and 409,
 * which the caller must not mistake for an outage, reject unchanged.
 */
export async function previewAnswer(questionId: string, latex: string, signal: AbortSignal): Promise<PreviewAnswerResponse> {
	const request: PreviewAnswerRequest = { questionId, latex };
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<PreviewAnswerResponse>((resolve) => {
		timer = setTimeout(() => resolve({ status: "unchecked" }), PREVIEW_TIMEOUT_MS);
	});
	const asked = (async (): Promise<PreviewAnswerResponse> => {
		try {
			const response = await axios.post(PARTICIPANT_PREVIEW_URL, request, { ...JSON_REQUEST, signal, timeout: PREVIEW_TIMEOUT_MS });
			const parsed = previewAnswerResponseSchema.safeParse(response.data);
			return parsed.success ? parsed.data : { status: "unchecked" };
		} catch (error) {
			const status = errorStatus(error);
			if (isAbort(error) || status === 400 || status === 401 || status === 409) {
				throw error;
			}
			return { status: "unchecked" };
		}
	})();
	try {
		return await Promise.race([asked, timedOut]);
	} finally {
		clearTimeout(timer);
		// A request that lost the race may still fail later; nobody is waiting for it.
		asked.catch(() => {});
	}
}
