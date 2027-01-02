/**
 * realtime/presenterSocket.ts
 *
 * A paired projector's live updates (ADR-017). The presenter cookie names the
 * session, so `presenter:watch` carries only its ack, which carries the
 * screen. It watches on every connect, as rooms are lost when the connection
 * drops, and tries again with backoff while the service is unavailable, as
 * `followSession` does. The presenter room's pushes are passed on once they
 * parse; ordering them is `createPresenterScreenState`'s job.
 *
 * A projector that is no longer paired (its watch refused as not paired,
 * `presenter:disconnected`, a handshake without a presenter cookie, or a
 * failing transport or any other refused handshake while
 * `GET /api/presenters/me/screen` answers 401) stops for good through
 * `onUnpaired`; any other refusal through `onStopped`.
 */

import { PARTICIPANT_SOCKET_ERRORS, PRESENTER_SOCKET_ERRORS, type PresenterScreen, presenterWatchAckSchema, type QuestionResultsEnvelope, type ResponseCountUpdate, responseCountUpdateSchema, type SessionState, sessionStateSchema } from "@engageed/shared";
import { parseResults, safely, whenTypesLoaded } from "@/api/envelopes";
import { fetchPresenterScreen } from "@/api/presenters";
import { createSessionSocket, LIVE_UPDATES_UNAVAILABLE_MESSAGE, RETRY_DELAYS_MS, SERVICE_UNAVAILABLE, WATCH_ACK_TIMEOUT_MS, WATCH_FAILED_MESSAGE } from "./sessionSocket";

export interface PresenterWatchHandlers {
	/** The screen each watch acks with. */
	onScreen: (screen: PresenterScreen) => void
	onState: (state: SessionState) => void
	onResponseCount: (update: ResponseCountUpdate) => void
	onResults: (results: QuestionResultsEnvelope) => void
	/** True once connected, false when the connection fails or drops. */
	onConnectionChange: (connected: boolean) => void
	/** The projector is not paired any more; the connection is closed. Called at most once, as is `onStopped`. */
	onUnpaired: () => void
	/** Live updates stopped for another reason; `message` is a sentence safe to show. */
	onStopped: (message: string) => void
}

/** Follows the session this browser's presenter cookie is paired with until the returned function is called. */
export function watchAsPresenter(handlers: PresenterWatchHandlers): () => void {
	const socket = createSessionSocket();
	let stopped = false;
	let checking = false;
	/** What to do once the read under way finds the projector still paired, or cannot tell. */
	let unlessUnpaired: (() => void) | undefined;
	/** Retries since the last watch the server acked with a screen. */
	let attempt = 0;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;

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

	function stop() {
		stopped = true;
		clearTimeout(retryTimer);
		socket.off();
		socket.disconnect();
	}

	function stopUnpaired() {
		if (!stopped) {
			stop();
			handlers.onUnpaired();
		}
	}

	function stopWith(message: string) {
		if (!stopped) {
			stop();
			handlers.onStopped(message);
		}
	}

	function watch() {
		socket.timeout(WATCH_ACK_TIMEOUT_MS).emit("presenter:watch", (error: Error | null, reply: unknown) => {
			if (stopped) {
				return;
			}
			if (error || (reply as { error?: unknown } | null)?.error === SERVICE_UNAVAILABLE) {
				retryLater(() => {
					if (socket.connected) {
						watch();
					}
				});
				return;
			}
			const ack = presenterWatchAckSchema.safeParse(reply);
			if (!ack.success) {
				stopWith(WATCH_FAILED_MESSAGE);
			} else if (ack.data.ok) {
				attempt = 0;
				handlers.onScreen(ack.data.screen);
			} else if (ack.data.error === PRESENTER_SOCKET_ERRORS.notPaired) {
				stopUnpaired();
			} else {
				stopWith(ack.data.error);
			}
		});
	}

	/**
	 * socket.io-client retries a failed transport by itself, without end: stop
	 * once the projector is not paired. `otherwise` runs when the read does
	 * not say so.
	 */
	function checkStillPaired(otherwise?: () => void) {
		if (otherwise) {
			unlessUnpaired = otherwise;
		}
		if (checking) {
			return;
		}
		checking = true;
		const notUnpaired = () => {
			checking = false;
			const next = unlessUnpaired;
			unlessUnpaired = undefined;
			next?.();
		};
		fetchPresenterScreen().then(
			(screen) => {
				if (!screen) {
					checking = false;
					stopUnpaired();
				} else {
					notUnpaired();
				}
			},
			notUnpaired,
		);
	}

	socket.on("connect", () => {
		// This connection watches now: a retry left from an earlier one would watch twice.
		clearTimeout(retryTimer);
		handlers.onConnectionChange(true);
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
		if (socket.active) {
			checkStillPaired();
		} else if (error.message === SERVICE_UNAVAILABLE) {
			retryLater(() => socket.connect());
		} else if (error.message === PARTICIPANT_SOCKET_ERRORS.notJoined) {
			// The handshake found no presenter cookie that verifies, as after it expired.
			stopUnpaired();
		} else {
			// A stale instructor cookie can be refused first, though the presenter cookie has expired too.
			checkStillPaired(() => stopWith(LIVE_UPDATES_UNAVAILABLE_MESSAGE));
		}
	});

	socket.on("session:state", (pushed) => {
		const parsed = sessionStateSchema.safeParse(pushed);
		if (parsed.success) {
			handlers.onState(parsed.data);
		}
	});

	socket.on("session:responseCount", (pushed) => {
		const parsed = responseCountUpdateSchema.safeParse(pushed);
		if (parsed.success) {
			handlers.onResponseCount(parsed.data);
		}
	});

	socket.on("session:results", (pushed) => {
		// A bundled type's part may still be loading; its schema must parse the push.
		whenTypesLoaded([pushed], () => {
			if (stopped) {
				return;
			}
			const parsed = safely(parseResults, pushed);
			if (parsed.success) {
				handlers.onResults(parsed.data);
			}
		});
	});

	socket.on("presenter:disconnected", stopUnpaired);

	socket.connect();

	return stop;
}
