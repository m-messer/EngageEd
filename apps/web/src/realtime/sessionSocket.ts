/**
 * realtime/sessionSocket.ts
 *
 * The app's Socket.IO client, in one place so pages share it and tests can
 * fake `socket.io-client` at the package boundary. The API serves Socket.IO
 * on the same origin at `/socket.io` and signs the connection in with the
 * session cookie, so there is nothing to configure.
 *
 * `watchSession` follows one session: it watches it on every connect
 * (rooms are lost when the connection drops), passes on the state the watch
 * acks with and every `session:state` push (only ever a newer state than
 * the last one passed on), and says when the connection
 * drops and when it comes back, so the caller can refetch what it missed.
 */

import {
	type SessionClientToServerEvents,
	type SessionServerToClientEvents,
	type SessionState,
	sessionStateSchema,
	watchSessionAckSchema,
} from "@engageed/shared";
import { isNewer } from "@/api/sessions";
import { io, type Socket } from "socket.io-client";

export type SessionSocket = Socket<SessionServerToClientEvents, SessionClientToServerEvents>;

/** How long to wait for the server to acknowledge a watch. */
export const WATCH_ACK_TIMEOUT_MS = 10_000;

export const WATCH_FAILED_MESSAGE = "Live updates could not start. Reload the page to try again.";
export const LIVE_UPDATES_UNAVAILABLE_MESSAGE = "Live updates are unavailable. Reload the page to try again.";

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
	/** A sentence safe to show: the watch was refused or live updates stopped for good. */
	onError: (message: string) => void
}

/** Watches the session until the returned function is called. */
export function watchSession(sessionId: string, handlers: SessionWatchHandlers): () => void {
	const socket = createSessionSocket();
	let stopped = false;
	let connectedBefore = false;
	/** The updatedAt of the newest state passed on: acks and pushes can arrive out of order. */
	let newest: string | null = null;

	function passOn(state: SessionState) {
		if (!isNewer(state.updatedAt, newest)) return;
		newest = state.updatedAt;
		handlers.onState(state);
	}

	function watch() {
		socket.timeout(WATCH_ACK_TIMEOUT_MS).emit("session:watch", { sessionId }, (error: Error | null, reply: unknown) => {
			if (stopped) return;
			const ack = error ? undefined : watchSessionAckSchema.safeParse(reply);
			if (!ack?.success) {
				handlers.onError(WATCH_FAILED_MESSAGE);
			} else if (ack.data.ok) {
				passOn(ack.data.state);
			} else {
				handlers.onError(ack.data.error);
			}
		});
	}

	socket.on("connect", () => {
		handlers.onConnectionChange(true);
		if (connectedBefore) handlers.onReconnect();
		connectedBefore = true;
		watch();
	});

	socket.on("disconnect", (reason) => {
		handlers.onConnectionChange(false);
		// socket.io-client retries by itself, except when the server closed the connection.
		if (reason === "io server disconnect") socket.connect();
	});

	socket.on("connect_error", () => {
		handlers.onConnectionChange(false);
		// Not retried: the server refused the handshake (signed out, wrong origin).
		if (!socket.active) handlers.onError(LIVE_UPDATES_UNAVAILABLE_MESSAGE);
	});

	socket.on("session:state", (pushed) => {
		const parsed = sessionStateSchema.safeParse(pushed);
		if (parsed.success && parsed.data.sessionId === sessionId) passOn(parsed.data);
	});

	socket.connect();

	return () => {
		stopped = true;
		socket.off();
		socket.disconnect();
	};
}
