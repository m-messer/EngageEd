import { createHash } from "node:crypto";
import type { Server as HttpServer } from "node:http";
import { createAdapter } from "@socket.io/redis-adapter";
import type { Redis, RedisOptions } from "ioredis";
import { Server } from "socket.io";
import {
	PARTICIPANT_SOCKET_ERRORS,
	SESSION_SOCKET_ERRORS,
	sessionInstructorRoom,
	sessionRoom,
	watchSessionRequestSchema,
	type SessionClientToServerEvents,
	type SessionQaState,
	type SessionServerToClientEvents,
	type SessionState,
	type WatchSessionAck,
} from "@engageed/shared";
import {
	cookieFromHeader,
	NOT_SIGNED_IN,
	sessionIdFromCookieHeader,
	type SessionCookieOptions,
} from "./middleware/auth";
import { describeErrorForLog } from "./middleware/errors";
import { participantCookieName } from "./routes/participants";
import { SESSION_NOT_FOUND, type SessionEvents } from "./routes/sessions";
import type { AuthService } from "./services/auth";
import { DependencyUnavailableError } from "./services/errors";
import type { LiveSessionStore } from "./services/live-sessions";
import { verifyParticipantToken, type ParticipantClaims, type ParticipantTokenOptions } from "./services/participant-tokens";
import type { ParticipantStore } from "./services/participants";
import { createRedisConnection } from "./services/redis";

export type RealtimeOptions = {
	/** Signs connections in exactly as the HTTP guard signs requests in. */
	auth: AuthService;
	/** Names the session cookie, and says (Secure) whether the site is served over https. */
	cookie: SessionCookieOptions;
	sessions: LiveSessionStore;
	/**
	 * Looks up the participant a socket's participant token names, on every
	 * `student:watch`. Without it and `participantToken`, the participant
	 * cookie is ignored and only instructors connect.
	 */
	participants?: ParticipantStore;
	/** Verifies participant tokens (ADR-008); only `secret` is used here. */
	participantToken?: ParticipantTokenOptions;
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
	/**
	 * Sends an event to the instructors watching a session, on every replica,
	 * and never to its students: for what students may not see.
	 */
	toInstructors<E extends keyof SessionServerToClientEvents>(
		sessionId: string,
		event: E,
		...args: Parameters<SessionServerToClientEvents[E]>
	): void;
	/** Disconnects this replica's clients and closes its Valkey connections. Leaves the http server to its owner. */
	close(): Promise<void>;
};

/** For an outage: the client retries on this sentence. */
export const SERVICE_UNAVAILABLE = SESSION_SOCKET_ERRORS.serviceUnavailable;
/** For anything else that should not have failed. */
export const SOMETHING_WENT_WRONG = SESSION_SOCKET_ERRORS.unexpected;
const VALKEY_CLOSE_TIMEOUT_MS = 1000;
/**
 * Each socket may send this many `student:watch` in a row, then one more per
 * interval: a token bucket, so a holder of an anonymous participant token
 * cannot loop the event into Postgres. A burst rather than a bare interval,
 * so a client's quick re-watch is still answered.
 */
export const STUDENT_WATCH_BURST = 5;
export const STUDENT_WATCH_INTERVAL_MS = 1000;

/**
 * Who a socket is: a signed-in instructor (`instructorId`, `authRoom`), a
 * participant whose token verified (`participant`), or both, when one browser
 * holds both cookies.
 */
type SocketData = {
	instructorId?: string;
	authRoom?: string;
	participant?: { id: string; sessionId: string };
};

/** Not worth retrying: no valid participant token, or its participant is gone. */
const NOT_JOINED = PARTICIPANT_SOCKET_ERRORS.notJoined;

/**
 * The room of every socket signed in with one sign-in session. Named by the
 * id's SHA-256, as the session store keys it: room names travel through
 * Valkey, and the id itself is a bearer secret.
 */
const authRoom = (authSessionId: string) => `auth:${createHash("sha256").update(authSessionId).digest("hex")}`;

/** Exactly the contract's Q&A state, whatever else the value given carries, since students see it. */
const exactQaState = ({ open, slot, perMinute }: SessionQaState): SessionQaState => ({ open, slot, perMinute });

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
	participants,
	participantToken,
	redisUrl,
	openValkey = createRedisConnection,
	log = console.error,
}: RealtimeOptions): Realtime {
	let closing: Promise<void> | undefined;
	const participantCookie = participantCookieName(cookie);

	/** The claims of a Cookie header's participant token, if it verifies now (signature and expiry). */
	function participantClaims(header: string | undefined): ParticipantClaims | undefined {
		const token = participantToken && cookieFromHeader(header, participantCookie);
		return token ? verifyParticipantToken(token, participantToken.secret) : undefined;
	}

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
		// the middleware below, which can answer with a reason. A participant
		// token needs no lookup to verify, so one that does not is refused here.
		allowRequest: (req, callback) => {
			callback(
				null,
				closing === undefined &&
					isSameOrigin(req.headers.origin, req.headers.host, cookie.secure) &&
					(sessionIdFromCookieHeader(req.headers.cookie, cookie) !== undefined ||
						participantClaims(req.headers.cookie) !== undefined),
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
	// guard, and the participant token, verified without a lookup (student:watch
	// looks its participant up). Either identity admits the socket; both are
	// kept. Neither cookie's value is ever logged.
	io.use((socket, next) => {
		const header = socket.request.headers.cookie;
		const claims = participantClaims(header);
		if (claims) {
			socket.data.participant = { id: claims.participantId, sessionId: claims.sessionId };
		}
		const sessionId = sessionIdFromCookieHeader(header, cookie);
		if (sessionId === undefined) {
			next(claims ? undefined : new Error(NOT_JOINED));
			return;
		}
		auth.authenticate(sessionId).then(
			(session) => {
				if (session) {
					socket.data.instructorId = session.user.id;
					socket.data.authRoom = authRoom(sessionId);
				}
				next(session || claims ? undefined : new Error(NOT_SIGNED_IN));
			},
			(error: unknown) => {
				// An outage need not cost a student their updates: a token that
				// verified admits the socket as its participant alone.
				if (claims && error instanceof DependencyUnavailableError) {
					log(`socket.io handshake: ${describeErrorForLog(error)}`);
					next();
					return;
				}
				next(new Error(failure("handshake", error)));
			},
		);
	});

	io.on("connection", (socket) => {
		// So signing out (on any replica) disconnects it: see sessionEnded.
		if (socket.data.authRoom !== undefined) {
			void socket.join(socket.data.authRoom);
		}

		// The payload is not typed on the wire: anything may arrive, with or without an ack.
		socket.on("session:watch", ((...args: unknown[]) => {
			const last = args[args.length - 1];
			const ack = typeof last === "function" ? (last as (result: WatchSessionAck) => void) : () => undefined;
			const payload = args.length > 0 && args[0] !== last ? args[0] : undefined;
			const instructorId = socket.data.instructorId;
			// A participant token never lets a socket watch this way.
			if (instructorId === undefined) {
				ack({ ok: false, error: NOT_SIGNED_IN });
				return;
			}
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
						await watch(instructorId, payload, {
							join: (sessionId) => socket.join([sessionRoom(sessionId), sessionInstructorRoom(sessionId)]),
							leave: async (sessionId) => {
								await socket.leave(sessionRoom(sessionId));
								await socket.leave(sessionInstructorRoom(sessionId));
							},
						}),
					);
				})
				.catch((error: unknown) => ack({ ok: false, error: failure("session:watch", error) }));
		}) as SessionClientToServerEvents["session:watch"]);

		// Per socket, so a reconnect starts with fresh limits.
		let studentWatchInFlight = false;
		let studentWatchTokens = STUDENT_WATCH_BURST;
		let studentWatchRefilledAt = Date.now();
		/** Takes a watch from the bucket, unless one is in flight or the bucket is empty. */
		function studentWatchAllowed(): boolean {
			const now = Date.now();
			const refills = Math.floor((now - studentWatchRefilledAt) / STUDENT_WATCH_INTERVAL_MS);
			if (refills > 0) {
				studentWatchTokens = Math.min(STUDENT_WATCH_BURST, studentWatchTokens + refills);
				studentWatchRefilledAt += refills * STUDENT_WATCH_INTERVAL_MS;
			}
			if (studentWatchInFlight || studentWatchTokens < 1) {
				return false;
			}
			studentWatchTokens -= 1;
			return true;
		}

		// No payload: the token names the session, whatever arrives.
		socket.on("student:watch", ((...args: unknown[]) => {
			const last = args[args.length - 1];
			const ack = typeof last === "function" ? (last as (result: WatchSessionAck) => void) : () => undefined;
			// Verified again from the handshake's cookie: a token that expired
			// since the handshake cannot watch anything new.
			const claims = socket.data.participant && participants && participantClaims(socket.request.headers.cookie);
			if (!claims) {
				ack({ ok: false, error: NOT_JOINED });
				return;
			}
			// Answered as an outage, which the client retries with backoff.
			if (!studentWatchAllowed()) {
				ack({ ok: false, error: SERVICE_UNAVAILABLE });
				return;
			}
			studentWatchInFlight = true;
			const sessionId = claims.sessionId.toLowerCase();
			joinAndRead(
				async () => (await participants.current(claims))?.session,
				{ join: () => socket.join(sessionRoom(sessionId)), leave: () => socket.leave(sessionRoom(sessionId)) },
			)
				// Before the ack, so a client that watches again on it is not turned away.
				.finally(() => {
					studentWatchInFlight = false;
				})
				.then((session) => {
					if (!session) {
						ack({ ok: false, error: NOT_JOINED });
						return;
					}
					// Exactly the contract's state: no join code or title.
					const { status, currentQuestionId, questionPhase, answerRevealed, resultsShown, updatedAt, qa } = session;
					ack({
						ok: true,
						state: { sessionId: session.sessionId, status, currentQuestionId, questionPhase, answerRevealed, resultsShown, updatedAt, qa: exactQaState(qa) },
					});
				})
				.catch((error: unknown) => ack({ ok: false, error: failure("student:watch", error) }));
		}) as unknown as SessionClientToServerEvents["student:watch"]);
	});

	/**
	 * Joins a room only if `read` finds what it guards, and answers what
	 * `read` finds after joining, so no change between the read and the join
	 * is missed. If that second read finds nothing (the session or participant
	 * was deleted) or fails, it leaves the room again.
	 */
	async function joinAndRead<T>(
		read: () => Promise<T | undefined>,
		membership: { join(): void | Promise<void>; leave(): void | Promise<void> },
	): Promise<T | undefined> {
		if (!(await read())) {
			return undefined;
		}
		await membership.join();
		let found: T | undefined;
		try {
			found = await read();
		} finally {
			if (!found) {
				await membership.leave();
			}
		}
		return found;
	}

	/** Joins the session's room if it is the instructor's, and answers its state (see joinAndRead). */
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
		const state = await joinAndRead(() => sessions.state(instructorId, sessionId), {
			join: () => membership.join(sessionId),
			leave: () => membership.leave(sessionId),
		});
		return state ? { ok: true, state } : { ok: false, error: SESSION_NOT_FOUND };
	}

	return {
		attach(server) {
			io.attach(server);
		},

		sessionChanged(state: SessionState) {
			// Exactly the contract's fields, whatever the caller passed.
			const { sessionId, status, currentQuestionId, questionPhase, answerRevealed, resultsShown, updatedAt, qa } = state;
			io.to(sessionRoom(sessionId)).emit("session:state", {
				sessionId,
				status,
				currentQuestionId,
				questionPhase,
				answerRevealed,
				resultsShown,
				updatedAt,
				qa: exactQaState(qa),
			});
		},

		toInstructors(sessionId, event, ...args) {
			io.to(sessionInstructorRoom(sessionId)).emit(event, ...args);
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
