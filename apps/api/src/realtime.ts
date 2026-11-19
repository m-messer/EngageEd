import { createHash } from "node:crypto";
import type { Server as HttpServer } from "node:http";
import { createAdapter } from "@socket.io/redis-adapter";
import type { Redis, RedisOptions } from "ioredis";
import { Server } from "socket.io";
import {
	SESSION_SOCKET_ERRORS,
	watchSessionRequestSchema,
	type SessionClientToServerEvents,
	type SessionServerToClientEvents,
	type SessionState,
	type WatchSessionAck,
} from "@engageed/shared";
import { NOT_SIGNED_IN, sessionIdFromCookieHeader, type SessionCookieOptions } from "./middleware/auth";
import { describeErrorForLog } from "./middleware/errors";
import { SESSION_NOT_FOUND, type SessionEvents } from "./routes/sessions";
import type { AuthService } from "./services/auth";
import { DependencyUnavailableError } from "./services/errors";
import type { LiveSessionStore } from "./services/live-sessions";
import { createRedisConnection } from "./services/redis";

export type RealtimeOptions = {
	/** Signs connections in exactly as the HTTP guard signs requests in. */
	auth: AuthService;
	/** Names the session cookie, and says (Secure) whether the site is served over https. */
	cookie: SessionCookieOptions;
	sessions: LiveSessionStore;
	/** With it, the Redis adapter on Valkey, so every replica shares rooms; without, one process. */
	redisUrl?: string;
	/** Opens the adapter's Valkey connections; defaults to `createRedisConnection`. Tests watch them through it. */
	openValkey?: (redisUrl: string, options: RedisOptions & { name: string }) => Redis;
	log?: (message: string) => void;
};

/** Socket.IO for live sessions: `sessionChanged` tells everyone watching, on any replica. */
export type Realtime = SessionEvents & {
	attach(server: HttpServer): void;
	/**
	 * Disconnects every socket signed in with this sign-in session, on every
	 * replica: give it as the auth service's `onSessionEnded`. Never throws.
	 */
	sessionEnded(authSessionId: string): void;
	/** Disconnects this replica's clients and closes its Valkey connections. Leaves the http server to its owner. */
	close(): Promise<void>;
};

/** For an outage: the client retries on this sentence. */
export const SERVICE_UNAVAILABLE = SESSION_SOCKET_ERRORS.serviceUnavailable;
/** For anything else that should not have failed. */
export const SOMETHING_WENT_WRONG = SESSION_SOCKET_ERRORS.unexpected;
const VALKEY_CLOSE_TIMEOUT_MS = 1000;

type SocketData = { instructorId: string; authRoom: string };

const room = (sessionId: string) => `session:${sessionId.toLowerCase()}`;

/**
 * The room of every socket signed in with one sign-in session. Named by the
 * id's SHA-256, as the session store keys it: room names travel through
 * Valkey, and the id itself is a bearer secret.
 */
const authRoom = (authSessionId: string) => `auth:${createHash("sha256").update(authSessionId).digest("hex")}`;

/**
 * Whether a handshake's Origin header is the request's own origin: the
 * scheme (https when the session cookie is Secure, since it is only sent
 * then) and the Host header. No Origin is allowed: browsers send one with
 * every WebSocket and cross-origin request, and leave it off same-origin
 * long-polling GETs. Refusing every other Origin stops another site's page
 * from opening a socket with the instructor's cookie.
 */
export function isSameOrigin(origin: string | undefined, host: string | undefined, secure: boolean): boolean {
	if (origin === undefined) {
		return true;
	}
	if (!host) {
		return false;
	}
	// Both name the port only when it is not the scheme's default, so the
	// serialised origin compares as a string; "null", paths and user info never match.
	return origin.toLowerCase() === `${secure ? "https" : "http"}://${host.toLowerCase()}`;
}

/**
 * Wraps `client`'s commands that the Redis adapter sends without handling
 * their failure, so a Valkey outage loses a broadcast (watchers rewatch on
 * reconnect) instead of crashing the process with an unhandled rejection.
 */
export function catchRejections(client: Redis, name: string, log: (message: string) => void): Redis {
	for (const method of ["publish", "subscribe", "psubscribe", "unsubscribe", "punsubscribe"] as const) {
		const original = (client[method] as (...args: unknown[]) => Promise<unknown>).bind(client);
		(client as unknown as Record<string, unknown>)[method] = (...args: unknown[]) =>
			original(...args).catch((error: unknown) => {
				log(`socket.io (${name}): ${method} failed: ${error instanceof Error ? error.message : "unknown error"}`);
				return undefined;
			});
	}
	return client;
}

/** Resolves when `promise` settles or after `ms`, whichever is first; never rejects. */
function settledWithin(promise: Promise<unknown> | void, ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref();
		Promise.resolve(promise)
			.catch(() => undefined)
			.finally(() => {
				clearTimeout(timer);
				resolve();
			});
	});
}

export function createRealtime({
	auth,
	cookie,
	sessions,
	redisUrl,
	openValkey = createRedisConnection,
	log = console.error,
}: RealtimeOptions): Realtime {
	let closing: Promise<void> | undefined;

	/** The sentence a client is told for `error`; an unexpected one is logged, scrubbed. */
	function failure(where: string, error: unknown): string {
		if (error instanceof DependencyUnavailableError) {
			return SERVICE_UNAVAILABLE;
		}
		log(`socket.io ${where}: ${describeErrorForLog(error)}`);
		return SOMETHING_WENT_WRONG;
	}
	const io = new Server<SessionClientToServerEvents, SessionServerToClientEvents, Record<string, never>, SocketData>({
		path: "/socket.io",
		serveClient: false,
		// Engine.io asks this only for a request without a sid: the first
		// long-poll that opens an engine connection, or a WebSocket that opens
		// one directly (an upgrade of an open connection is not asked). Before
		// anything else: the Origin must be this host (never CORS), and a
		// session cookie must be there, so a client that cannot be signed in
		// never holds an engine connection. Whether it signs in is decided by
		// the middleware below, which can answer with a reason.
		allowRequest: (req, callback) => {
			callback(
				null,
				closing === undefined &&
					isSameOrigin(req.headers.origin, req.headers.host, cookie.secure) &&
					sessionIdFromCookieHeader(req.headers.cookie, cookie) !== undefined,
			);
		},
	});

	const valkey: Redis[] = [];
	if (redisUrl !== undefined) {
		// Not request connections: the subscriber must wait out an outage and
		// resubscribe, and a publish is fire-and-forget.
		// connectionName: shown by CLIENT LIST, so an operator can tell them apart.
		const pub = catchRejections(
			openValkey(redisUrl, { name: "socket.io-pub", connectionName: "engageed:socket.io-pub" }),
			"pub",
			log,
		);
		const sub = catchRejections(
			openValkey(redisUrl, { name: "socket.io-sub", connectionName: "engageed:socket.io-sub", maxRetriesPerRequest: null }),
			"sub",
			log,
		);
		valkey.push(pub, sub);
		// The adapter itself emits no "error" (8.x): Valkey errors come from the
		// clients, logged by createRedisConnection, and failed commands from
		// catchRejections.
		io.adapter(createAdapter(pub, sub));
	}

	// Once per connection: the same session cookie and AuthService as the HTTP
	// guard. The cookie's value is never logged.
	io.use((socket, next) => {
		const sessionId = sessionIdFromCookieHeader(socket.request.headers.cookie, cookie);
		if (sessionId === undefined) {
			next(new Error(NOT_SIGNED_IN));
			return;
		}
		auth.authenticate(sessionId).then(
			(session) => {
				if (!session) {
					next(new Error(NOT_SIGNED_IN));
					return;
				}
				socket.data.instructorId = session.user.id;
				socket.data.authRoom = authRoom(sessionId);
				next();
			},
			(error: unknown) => next(new Error(failure("handshake", error))),
		);
	});

	io.on("connection", (socket) => {
		// So signing out (on any replica) disconnects it: see sessionEnded.
		void socket.join(socket.data.authRoom);

		// The payload is not typed on the wire: anything may arrive, with or without an ack.
		socket.on("session:watch", ((...args: unknown[]) => {
			const last = args[args.length - 1];
			const ack = typeof last === "function" ? (last as (result: WatchSessionAck) => void) : () => undefined;
			const payload = args.length > 0 && args[0] !== last ? args[0] : undefined;
			// Signed in again on every watch, from the handshake's cookie: a
			// sign-in session that expired or ended since the handshake (and
			// whose disconnect this socket missed) cannot watch anything new.
			const authSessionId = sessionIdFromCookieHeader(socket.request.headers.cookie, cookie) ?? "";
			auth
				.authenticate(authSessionId)
				.then(async (signedIn) => {
					if (!signedIn) {
						ack({ ok: false, error: NOT_SIGNED_IN });
						socket.disconnect(true);
						return;
					}
					ack(
						await watch(socket.data.instructorId, payload, {
							join: (sessionId) => socket.join(room(sessionId)),
							leave: (sessionId) => socket.leave(room(sessionId)),
						}),
					);
				})
				.catch((error: unknown) => ack({ ok: false, error: failure("session:watch", error) }));
		}) as SessionClientToServerEvents["session:watch"]);
	});

	/**
	 * Joins the session's room if it is the instructor's, and answers its
	 * state as read after joining, so no change between the read and the join
	 * is missed. If that second read finds nothing (the session was deleted
	 * with its collection) or fails, it leaves the room again.
	 */
	async function watch(
		instructorId: string,
		payload: unknown,
		membership: { join(sessionId: string): void | Promise<void>; leave(sessionId: string): void | Promise<void> },
	): Promise<WatchSessionAck> {
		const parsed = watchSessionRequestSchema.safeParse(payload);
		if (!parsed.success) {
			return { ok: false, error: SESSION_NOT_FOUND };
		}
		const sessionId = parsed.data.sessionId.toLowerCase();
		if (!(await sessions.state(instructorId, sessionId))) {
			return { ok: false, error: SESSION_NOT_FOUND };
		}
		await membership.join(sessionId);
		let state: SessionState | undefined;
		try {
			state = await sessions.state(instructorId, sessionId);
		} finally {
			if (!state) {
				await membership.leave(sessionId);
			}
		}
		return state ? { ok: true, state } : { ok: false, error: SESSION_NOT_FOUND };
	}

	return {
		attach(server) {
			io.attach(server);
		},

		sessionChanged(state: SessionState) {
			// Exactly the contract's fields, whatever the caller passed.
			const { sessionId, status, currentQuestionId, updatedAt } = state;
			io.to(room(sessionId)).emit("session:state", { sessionId, status, currentQuestionId, updatedAt });
		},

		sessionEnded(authSessionId) {
			// Through the adapter, so every replica disconnects its own sockets in the room.
			try {
				io.in(authRoom(authSessionId)).disconnectSockets(true);
			} catch (error) {
				log(`socket.io sign-out: ${describeErrorForLog(error)}`);
			}
		},

		close() {
			closing ??= (async () => {
				// This replica's clients only: io.disconnectSockets would go through
				// the adapter and disconnect the other replicas' too. io.close() is
				// not used because it also waits for the http server to close.
				io.local.disconnectSockets(true);
				io.engine?.close();
				await settledWithin(io.of("/").adapter.close(), VALKEY_CLOSE_TIMEOUT_MS);
				await Promise.all(
					valkey.map(async (client) => {
						await settledWithin(client.quit(), VALKEY_CLOSE_TIMEOUT_MS);
						// quit() resolves on Valkey's OK, before the socket has closed.
						const ended = client.status === "end" ? undefined : new Promise((resolve) => client.once("end", resolve));
						client.disconnect();
						// Between reconnect attempts there is no socket to close, so no
						// "end" comes; disconnect() has cancelled the next attempt.
						if (ended && client.status !== "reconnecting") {
							await settledWithin(ended, VALKEY_CLOSE_TIMEOUT_MS);
						}
					}),
				);
			})();
			return closing;
		},
	};
}
