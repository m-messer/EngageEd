/**
 * realtime/sessionPins.ts
 *
 * Which version of each question a live session shows (ADR-010), as its
 * instructor sees it: fetched with `GET …/pins` when the page loads and after
 * every open and close. A question edited since the session pinned it gets a
 * note saying what reopening it will show: the edit, when nobody in this
 * session has answered it, or else nothing new until the next session.
 *
 * The notes only help: a failed fetch drops them and says nothing, so the
 * session page works as before. Replies can arrive out of order, so only the
 * latest fetch is applied, and none after `reset` or a change of session.
 */

import type { SessionPin } from "@engageed/shared";
import { ref } from "vue";
import { getSessionPins } from "@/api/sessions";

export const REOPEN_SHOWS_EDIT = "Reopen to show the edited version";
export const SHOWS_NEXT_SESSION = "Edited: shows from the next session";

/** `sessionId` gives the session the pins are for: replies for any other are ignored. */
export function useSessionPins(sessionId: () => string | null) {
	const pins = ref<SessionPin[]>([]);

	let latestFetch = 0;

	/** Fetches the session's pins, replacing those held; a failure leaves none. */
	async function refetch() {
		const session = sessionId();
		if (!session) {
			return;
		}
		const thisFetch = ++latestFetch;
		try {
			const fetched = await getSessionPins(session);
			if (thisFetch === latestFetch && sessionId() === session) {
				pins.value = fetched;
			}
		} catch {
			if (thisFetch === latestFetch) {
				pins.value = [];
			}
		}
	}

	/** Holds no pins; any fetch in flight is ignored. */
	function reset() {
		latestFetch++;
		pins.value = [];
	}

	/** What reopening this question would show, when it has been edited since the session pinned it; else null. */
	function noteFor(questionId: string): string | null {
		const found = pins.value.find((pin) => pin.questionId === questionId);
		if (!found?.editedSincePinned) {
			return null;
		}
		return found.answeredInSession ? SHOWS_NEXT_SESSION : REOPEN_SHOWS_EDIT;
	}

	return { refetch, reset, noteFor };
}
