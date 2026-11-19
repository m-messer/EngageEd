/**
 * api/participants.ts
 *
 * The student calls. Students never sign in: joining a live session by its
 * code sets an httpOnly participant cookie (ADR-008), and `me` reads it back,
 * so nothing here sees or stores a token. A 401 from these endpoints means
 * "not joined", never "signed out": the router guard's interceptor ignores
 * them (see `createUnauthorizedHandler`).
 */

import { type JoinSessionRequest, type ParticipantSessionResponse, participantSessionResponseSchema } from "@engageed/shared";
import axios from "axios";
import { errorStatus, JSON_READ, JSON_REQUEST } from "./client";

export const PARTICIPANTS_URL = "/api/participants";
export const PARTICIPANT_ME_URL = `${PARTICIPANTS_URL}/me`;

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
		if (errorStatus(error) === 401) return null;
		throw error;
	}
}
