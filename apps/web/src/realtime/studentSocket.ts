/**
 * realtime/studentSocket.ts
 *
 * A student's live updates. The participant cookie names the session, so
 * `student:watch` carries no payload; otherwise it follows the session as
 * `watchSession` does (rewatch on every connect, newest state only, backoff
 * while the service is unavailable). There is no instructor sign-in to check:
 * when the transport fails, `GET /api/participants/me` says whether this
 * browser is still in the session, since a handshake refused for an expired
 * cookie, or for one replaced by joining another session, would otherwise be
 * retried without end.
 */

import { fetchParticipant } from "@/api/participants";
import { followSession, type SessionWatchHandlers, WATCH_ACK_TIMEOUT_MS } from "./sessionSocket";

export type StudentWatchHandlers = Pick<SessionWatchHandlers, "onState" | "onStopped">
	& Partial<Pick<SessionWatchHandlers, "onConnectionChange" | "onReconnect">>;

/** Follows the session the participant joined until the returned function is called. */
export function watchAsStudent(sessionId: string, handlers: StudentWatchHandlers): () => void {
	let checking = false;

	/** Stops once this browser is no longer in the session; no answer leaves socket.io-client retrying. */
	function checkStillJoined(stopSignedOut: () => void) {
		if (checking) {
			return;
		}
		checking = true;
		fetchParticipant().then(
			(participant) => {
				checking = false;
				if (participant?.session.sessionId !== sessionId) {
					stopSignedOut();
				}
			},
			() => {
				checking = false;
			},
		);
	}

	return followSession(
		sessionId,
		(socket, ack) => socket.timeout(WATCH_ACK_TIMEOUT_MS).emit("student:watch", ack),
		{ onConnectionChange: () => undefined, onReconnect: () => undefined, ...handlers },
		{ onTransportFailure: checkStillJoined },
	);
}
