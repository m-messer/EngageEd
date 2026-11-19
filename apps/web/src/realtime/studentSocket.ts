/**
 * realtime/studentSocket.ts
 *
 * A student's live updates. The participant cookie names the session, so
 * `student:watch` carries no payload; otherwise it follows the session as
 * `watchSession` does (rewatch on every connect, newest state only, backoff
 * while the service is unavailable). There is no instructor sign-in to check.
 */

import { followSession, type SessionWatchHandlers, WATCH_ACK_TIMEOUT_MS } from "./sessionSocket";

export type StudentWatchHandlers = Pick<SessionWatchHandlers, "onState" | "onStopped">
	& Partial<Pick<SessionWatchHandlers, "onConnectionChange" | "onReconnect">>;

/** Follows the session the participant joined until the returned function is called. */
export function watchAsStudent(sessionId: string, handlers: StudentWatchHandlers): () => void {
	return followSession(
		sessionId,
		(socket, ack) => socket.timeout(WATCH_ACK_TIMEOUT_MS).emit("student:watch", ack),
		{ onConnectionChange: () => undefined, onReconnect: () => undefined, ...handlers },
	);
}
