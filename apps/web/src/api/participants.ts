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
	type CurrentQuestionResponse,
	currentQuestionResponseSchema,
	type JoinSessionRequest,
	type ParticipantSessionResponse,
	participantSessionResponseSchema,
	type SubmitResponseRequest,
	type SubmitResponseResponse,
	submitResponseResponseSchema,
} from "@engageed/shared";
import axios from "axios";
import { errorStatus, JSON_READ, JSON_REQUEST } from "./client";

export const PARTICIPANTS_URL = "/api/participants";
export const PARTICIPANT_ME_URL = `${PARTICIPANTS_URL}/me`;
export const PARTICIPANT_QUESTION_URL = `${PARTICIPANT_ME_URL}/question`;
export const PARTICIPANT_RESPONSE_URL = `${PARTICIPANT_ME_URL}/response`;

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

/**
 * `GET /api/participants/me/question`: the session's open question as a
 * student sees it, and the answer this participant already sent to it. Both
 * are null between questions and once the session has ended.
 */
export async function currentQuestion(): Promise<CurrentQuestionResponse> {
	const response = await axios.get(PARTICIPANT_QUESTION_URL, JSON_READ);
	return currentQuestionResponseSchema.parse(response.data);
}

/**
 * `PUT /api/participants/me/response`: answers the open question, replacing
 * any earlier answer. 409 `QUESTION_CLOSED` once it is not open, 400 for an
 * answer it cannot take, 429 for answering too quickly.
 */
export async function submitResponse(request: SubmitResponseRequest): Promise<SubmitResponseResponse> {
	const response = await axios.put(PARTICIPANT_RESPONSE_URL, request, JSON_REQUEST);
	return submitResponseResponseSchema.parse(response.data);
}
