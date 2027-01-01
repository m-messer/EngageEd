/**
 * api/presenters.ts
 *
 * Projectors paired with a live session (ADR-017). The instructor asks for a
 * single-use code, counts the paired projectors and disconnects them, all
 * under the session and behind the sign-in. The projector, which never signs
 * in, pairs with the code and then reads its screen by the httpOnly presenter
 * cookie that pairing sets, so nothing here sees or stores a token. A 401
 * from the projector's endpoints means "not paired", never "signed out": the
 * router guard's interceptor ignores them (see `createUnauthorizedHandler`).
 */

import { type CreatePresenterCodeRequest, type DisconnectPresentersRequest, type PairPresenterRequest, type PresenterCodeResponse, presenterCodeResponseSchema, presenterCountResponseSchema, type PresenterScreen, presenterScreenResponseSchema } from "@engageed/shared";
import axios from "axios";
import { errorStatus, JSON_READ, JSON_REQUEST } from "./client";
import { sessionUrl } from "./sessions";

export const PRESENTERS_URL = "/api/presenters";
export const PRESENTER_SCREEN_URL = `${PRESENTERS_URL}/me/screen`;

/**
 * `POST /api/presenters`: pairs this browser with the session the code is
 * for (204, setting the presenter cookie). Pass the code as
 * `presenterCodeSchema` gives it. 400 `INVALID_PRESENTER_CODE` for any code
 * that does not work, 429 for too many attempts.
 */
export async function pairPresenter(code: string): Promise<void> {
	const body: PairPresenterRequest = { code };
	await axios.post(PRESENTERS_URL, body, JSON_REQUEST);
}

/**
 * `GET /api/presenters/me/screen`: what this paired projector shows now, or
 * `null` when the API answers 401 (never paired, disconnected, or expired).
 * Any other failure rejects.
 */
export async function fetchPresenterScreen(): Promise<PresenterScreen | null> {
	try {
		const response = await axios.get(PRESENTER_SCREEN_URL, JSON_READ);
		return presenterScreenResponseSchema.parse(response.data).screen;
	} catch (error) {
		if (errorStatus(error) === 401) {
			return null;
		}
		throw error;
	}
}

/** `POST /api/sessions/:sessionId/presenter-codes`: a new code for a projector. 409 once the session has ended. */
export async function createPresenterCode(sessionId: string): Promise<PresenterCodeResponse> {
	const body: CreatePresenterCodeRequest = {};
	const response = await axios.post(`${sessionUrl(sessionId)}/presenter-codes`, body, JSON_REQUEST);
	return presenterCodeResponseSchema.parse(response.data);
}

/** `GET /api/sessions/:sessionId/presenters`: how many projectors are paired with the session. */
export async function countPresenters(sessionId: string): Promise<number> {
	const response = await axios.get(`${sessionUrl(sessionId)}/presenters`, JSON_READ);
	return presenterCountResponseSchema.parse(response.data).count;
}

/** `DELETE /api/sessions/:sessionId/presenters`: disconnects every projector paired with the session. */
export async function disconnectPresenters(sessionId: string): Promise<void> {
	const body: DisconnectPresentersRequest = {};
	await axios.delete(`${sessionUrl(sessionId)}/presenters`, { ...JSON_REQUEST, data: body });
}
