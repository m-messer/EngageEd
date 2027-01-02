/**
 * realtime/sessionSocket.ts
 *
 * The app's Socket.IO client, in one place so pages share it and tests can
 * fake `socket.io-client` at the package boundary. The API serves Socket.IO
 * on the same origin at `/socket.io` and signs the connection in with the
 * session cookie, so there is nothing to configure.
 *
 * `watchSession` follows one session (`followSession` does the work, which
 * the student's watch shares): it watches it on every connect
 * (rooms are lost when the connection drops), passes on the state the watch
 * acks with and every `session:state` push (only ever a newer state than
 * the last one passed on), and says when the connection
 * drops and when it comes back, so the caller can refetch what it missed.
 * While the API says the service is unavailable (or a watch goes unanswered)
 * it tries again with backoff (`RETRY_DELAYS_MS`).
 *
 * An instructor's watch also joins the instructor room, which carries
 * `session:results`: those are passed on as they come (validated, this
 * session only). Keeping the highest `version` per question is the caller's
 * job, since the replies of `GET results` take part in the same rule. The
 * instructor room's `qa:asked` and `qa:withdrawn` (F18) are passed on too,
 * once the contract accepts them; laying them over `GET …/qa` by id is the
 * caller's job.
 */

import {
	type QaQuestion,
	type QaWithdrawn,
	qaQuestionSchema,
	qaWithdrawnSchema,
	SESSION_SOCKET_ERRORS,
	type QuestionResultsEnvelope,
	type SessionClientToServerEvents,
	type SessionServerToClientEvents,
	type SessionState,
	sessionStateSchema,
	watchSessionAckSchema,
} from "@engageed/shared";
import { fetchCurrentUser } from "@/api/auth";
import { parseResults, safely, whenTypesLoaded } from "@/api/envelopes";
import { isNewer } from "@/api/sessions";
import { io, type Socket } from "socket.io-client";

export type SessionSocket = Socket<SessionServerToClientEvents, SessionClientToServerEvents>;

/** How long to wait for the server to acknowledge a watch. */
export const WATCH_ACK_TIMEOUT_MS = 10_000;

export const WATCH_FAILED_MESSAGE = "Live updates could not start. Reload the page to try again.";
export const LIVE_UPDATES_UNAVAILABLE_MESSAGE = "Live updates are unavailable. Reload the page to try again.";

/** The sentence the API refuses a handshake or a watch with during an outage. */
export const SERVICE_UNAVAILABLE = SESSION_SOCKET_ERRORS.serviceUnavailable;

/** The sentence the API refuses a handshake with when the cookie signs nobody in. */
export const NOT_SIGNED_IN = SESSION_SOCKET_ERRORS.notSignedIn;

/** Why live updates stopped for good: they are not retried after this. */
export type LiveUpdatesStop =
	| { reason: "signed-out" }
	/** `message` is a sentence safe to show. */
	| { reason: "error", message: string };

/** How long to wait before each retry while the service is unavailable; the last repeats. */
export const RETRY_DELAYS_MS = [1000, 2000, 5000, 10_000] as const;

/** A Socket.IO connection to the API, not yet connected: call `connect()` once its handlers are on. */
export function createSessionSocket(): SessionSocket {
	return io({ path: "/socket.io", autoConnect: false });
}

export interface SessionWatchHandlers {
	/** The session's state: in reply to the watch, and after every change. */
	onState: (state: SessionState) => void
	/** True once connected, false when the connection fails or drops. */
	onConnectionChange: (connected: boolean) => void
	/** Connected again after a drop: anything that changed meanwhile was missed. */
	onReconnect: () => void
	/** Live updates stopped for good (the connection is closed): signed out, or refused. Called at most once. */
	onStopped: (stop: LiveUpdatesStop) => void
	/**
	 * A watch succeeded, on the first connect and after every reconnect: from
	 * now on the room's pushes arrive, and anything before was missed.
	 */
	onWatched?: () => void
	/** A question's results, pushed to the instructor room (in any order: compare `version`). */
	onResults?: (results: QuestionResultsEnvelope) => void
	/** A student asked an audience question, pushed to the instructor room. */
	onQaAsked?: (question: QaQuestion) => void
	/** A student withdrew an audience question, pushed to the instructor room. */
	onQaWithdrawn?: (withdrawn: QaWithdrawn) => void
}

/** Watches the session until the returned function is called. */
export function watchSession(sessionId: string, handlers: SessionWatchHandlers): () => void {
	let checkingSignIn = false;

	/**
	 * A handshake without a session cookie (after logging out in this browser)
	 * can be refused before Socket.IO reads it, which looks like any failed
	 * transport. `/api/auth/me` tells them apart: signed out stops; signed in,
	 * or no answer, leaves socket.io-client retrying.
	 */
	function checkSignedIn(stopSignedOut: () => void) {
		if (checkingSignIn) {
			return;
		}
		checkingSignIn = true;
		fetchCurrentUser().then(
			(user) => {
				checkingSignIn = false;
				if (!user) {
					stopSignedOut();
				}
			},
			() => {
				checkingSignIn = false;
			},
		);
	}

	return followSession(
		sessionId,
		(socket, ack) => socket.timeout(WATCH_ACK_TIMEOUT_MS).emit("session:watch", { sessionId }, ack),
		handlers,
		{ onTransportFailure: checkSignedIn },
	);
}

/** Sends the watch on `socket`, with `ack` as its acknowledgement (null error, reply) or timeout (error). */
export type SendWatch = (socket: SessionSocket, ack: (error: Error | null, reply: unknown) => void) => void;

export interface FollowOptions {
	/**
	 * The transport failed and socket.io-client is retrying by itself. Call
	 * `stopSignedOut` to give up as signed out (ignored once stopped).
	 */
	onTransportFailure?: (stopSignedOut: () => void) => void
}

/**
 * Follows one session over a new connection, sending the watch with
 * `sendWatch` on every connect, until the returned function is called. What
 * `watchSession` and the student's watch share.
 */
export function followSession(
	sessionId: string,
	sendWatch: SendWatch,
	handlers: SessionWatchHandlers,
	options: FollowOptions = {},
): () => void {
	const socket = createSessionSocket();
	let stopped = false;
	let connectedBefore = false;
	/** The updatedAt of the newest state passed on: acks and pushes can arrive out of order. */
	let newest: string | null = null;

	function passOn(state: SessionState) {
		if (!isNewer(state.updatedAt, newest)) {
			return;
		}
		newest = state.updatedAt;
		handlers.onState(state);
	}

	/** Retries since the last watch the server acked with a state. */
	let attempt = 0;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;

	/** Runs `retry` after the next delay in the backoff. */
	function retryLater(retry: () => void) {
		clearTimeout(retryTimer);
		const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
		attempt++;
		retryTimer = setTimeout(() => {
			if (!stopped) {
				retry();
			}
		}, delay);
	}

	function watch() {
		sendWatch(socket, (error, reply) => {
			if (stopped) {
				return;
			}
			// No answer in time, or the service is down: the session may well be fine, so ask again.
			// Disconnected meanwhile: the connect handler watches again instead.
			if (error || (reply as { error?: unknown } | null)?.error === SERVICE_UNAVAILABLE) {
				retryLater(() => {
					if (socket.connected) {
						watch();
					}
				});
				return;
			}
			const ack = watchSessionAckSchema.safeParse(reply);
			if (!ack.success) {
				stopFor({ reason: "error", message: WATCH_FAILED_MESSAGE });
			} else if (ack.data.ok && ack.data.state.sessionId !== sessionId) {
				// Not the session being followed (a student's cookie now names another): this socket is in the wrong room.
				stopFor({ reason: "error", message: WATCH_FAILED_MESSAGE });
			} else if (ack.data.ok) {
				attempt = 0;
				passOn(ack.data.state);
				handlers.onWatched?.();
			} else if (ack.data.error === NOT_SIGNED_IN) {
				// The sign-in ended after the handshake; the server disconnects next.
				stopFor({ reason: "signed-out" });
			} else {
				stopFor({ reason: "error", message: ack.data.error });
			}
		});
	}

	socket.on("connect", () => {
		handlers.onConnectionChange(true);
		if (connectedBefore) {
			handlers.onReconnect();
		}
		connectedBefore = true;
		watch();
	});

	socket.on("disconnect", (reason) => {
		handlers.onConnectionChange(false);
		// socket.io-client retries by itself, except when the server closed the connection.
		if (reason === "io server disconnect") {
			socket.connect();
		}
	});

	socket.on("connect_error", (error) => {
		handlers.onConnectionChange(false);
		// socket.active: the transport failed and socket.io-client retries by itself.
		if (socket.active) {
			options.onTransportFailure?.(() => {
				if (!stopped) {
					stopFor({ reason: "signed-out" });
				}
			});
			return;
		}
		// The server refused the handshake, which socket.io-client never retries.
		if (error.message === SERVICE_UNAVAILABLE) {
			retryLater(() => socket.connect());
		} else if (error.message === NOT_SIGNED_IN) {
			stopFor({ reason: "signed-out" });
		} else {
			stopFor({ reason: "error", message: LIVE_UPDATES_UNAVAILABLE_MESSAGE });
		}
	});

	socket.on("session:state", (pushed) => {
		const parsed = sessionStateSchema.safeParse(pushed);
		if (parsed.success && parsed.data.sessionId === sessionId) {
			passOn(parsed.data);
		}
	});

	socket.on("session:results", (pushed) => {
		// A bundled type's part may still be loading; its schema must parse the push.
		whenTypesLoaded([pushed], () => {
			// The part may arrive after the watch stopped, when nothing may be passed on.
			if (stopped) {
				return;
			}
			const parsed = safely(parseResults, pushed);
			if (parsed.success && parsed.data.sessionId === sessionId) {
				handlers.onResults?.(parsed.data);
			}
		});
	});

	socket.on("qa:asked", (pushed) => {
		const parsed = qaQuestionSchema.safeParse(pushed);
		if (parsed.success) {
			handlers.onQaAsked?.(parsed.data);
		}
	});

	socket.on("qa:withdrawn", (pushed) => {
		const parsed = qaWithdrawnSchema.safeParse(pushed);
		if (parsed.success) {
			handlers.onQaWithdrawn?.(parsed.data);
		}
	});

	function stop() {
		stopped = true;
		clearTimeout(retryTimer);
		socket.off();
		socket.disconnect();
	}

	/** Gives up: nothing more is retried or passed on. */
	function stopFor(reason: LiveUpdatesStop) {
		stop();
		handlers.onStopped(reason);
	}

	socket.connect();

	return stop;
}
