import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Express, Router } from "express";
import { Router as emptyRouter } from "express";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";
import request from "supertest";
import { io as connect, type Socket } from "socket.io-client";
import {
	JOIN_CODE_ALPHABET,
	JOIN_CODE_LENGTH,
	type SessionClientToServerEvents,
	type SessionServerToClientEvents,
	type PresenterWatchAck,
	type SessionState,
	type WatchSessionAck,
} from "@engageed/shared";
import type { CheckerFacade } from "@engageed/checkers";
import { type ApiRouter, createApp } from "../../src/app";
import { type schema } from "@engageed/db";
import type { SessionCookieOptions } from "../../src/middleware/auth";
import { createCollectionsRouter } from "../../src/routes/collections";
import { createQuestionsRouter } from "../../src/routes/questions";
import { createAuthService, type AuthService } from "../../src/services/auth";
import { createCollectionStore } from "../../src/services/collections";
import type { Postgres } from "../../src/services/postgres";
import { createQuestionStore } from "../../src/services/questions";
import { createRedisRateLimiter } from "../../src/services/rate-limit";
import { createRequestRedisConnection } from "../../src/services/redis";
import { createRedisSessionStore } from "../../src/services/sessions";
import { createRedisSignInFlowStore } from "../../src/services/sign-in-flows";
import { createUserStore } from "../../src/services/users";
import { DEFAULT_LIMITS, type FakeOidc, TEST_COOKIE } from "./auth";
import { questionsRouterOptions } from "./questions";
import { type ParticipantSeams, type ParticipantStore, TEST_PARTICIPANT_TOKEN } from "./participants";
import type { PresenterStore, PresentersRouterOptions } from "./presenters";
import type { ResponseStore, ResultsQueue } from "./responses";

/*
 * F6 "live sessions": the seams the acceptance tests build the API from.
 * The implementation must export exactly these (names and shapes), because
 * the tests wire the app the way src/index.ts will:
 *
 *   // apps/api/src/services/live-sessions.ts
 *   // (services/sessions.ts is already the sign-in session store.)
 *   export function createLiveSessionStore(
 *     db: NodePgDatabase<typeof schema>,
 *     options?: { newJoinCode?: () => string },   // default: random JOIN_CODE_LENGTH
 *   ): LiveSessionStore;                           //   characters of JOIN_CODE_ALPHABET
 *
 *   // apps/api/src/routes/sessions.ts
 *   // POST /  (mounted at /api/collections/:collectionId/sessions; mergeParams)
 *   export function createCollectionSessionsRouter(options: { sessions: LiveSessionStore }): Router;
 *   // GET /:sessionId, PUT /:sessionId/current-question, POST /:sessionId/end
 *   // (mounted at /api/sessions). After each successful change it calls
 *   // events.sessionChanged with the session's new state, whose updatedAt
 *   // is the updatedAt of the session that change answers with.
 *   export function createSessionsRouter(options: { sessions: LiveSessionStore; events: SessionEvents }): Router;
 *   export type SessionEvents = { sessionChanged(state: SessionState): void };
 *
 *   // apps/api/src/realtime.ts
 *   // Socket.IO on /socket.io. Not attached to anything until attach(); it
 *   // signs connections in with `auth` and the session cookie named by
 *   // `cookie`, answers session:watch from `sessions`, and with `redisUrl`
 *   // uses the Redis adapter over connections it opens itself (and closes in
 *   // close()); without it, the in-memory adapter (one process).
 *   export function createRealtime(options: {
 *     auth: AuthService;
 *     cookie: SessionCookieOptions;
 *     sessions: LiveSessionStore;
 *     redisUrl?: string;
 *   }): Realtime;
 *   export type Realtime = SessionEvents & {
 *     attach(server: http.Server): void;
 *     close(): Promise<void>;   // disconnects every client and closes its Valkey connections
 *   };
 *
 * `LiveSessionStore` is the implementer's to design: the tests only pass it
 * from createLiveSessionStore to the routers and createRealtime.
 *
 * F7 "student join", realtime slice: createRealtime also takes
 *
 *     participants: ParticipantStore;                       // createParticipantStore(db), as the router gets it
 *     participantToken: { secret: string; ttlSeconds: number };  // config.participantToken, as the router gets it
 *
 * and names the participant cookie from `cookie.secure` (__Host-engageed_participant
 * when Secure, else engageed_participant). A socket that carries only a valid
 * participant cookie connects; `student:watch` looks its participant up with
 * `participants.current(claims)` and joins that session's room.
 *
 * F19 "presenter view", slice presenter-realtime (ADR-017): createRealtime
 * also takes the option `screens`, the screen service the routers are given,
 * and names the presenter cookie from `cookie.secure`, verifying its token
 * with `participantToken.secret`. A socket that carries only a valid
 * presenter cookie connects; `presenter:watch` reads the screen with
 * `screens.screen(sessionId, { presenterId })` and joins the session's
 * presenter room. The sessions router is given the realtime as `events`, as
 * before, and drops the revoked projectors' sockets through it after
 * DELETE /:sessionId/presenters; the tests never name that method.
 *
 * The modules are loaded dynamically so that, before they exist, each test
 * fails on the behaviour it checks (a 404, a refused connection) rather than
 * the whole file failing to import. `seamLoadErrors` keeps why a module did
 * not load, and every spec has a test that fails with it.
 */

/** Opaque to the tests. */
export type LiveSessionStore = { readonly __liveSessionStore?: never } | object;

export type SessionEvents = { sessionChanged(state: SessionState): void };

export type Realtime = SessionEvents & {
	attach(server: Server): void;
	close(): Promise<void>;
};

export type RealtimeOptions = {
	auth: AuthService;
	cookie: SessionCookieOptions;
	sessions: LiveSessionStore;
	redisUrl?: string;
	/** F7: looks up the participant a socket's participant token names. */
	participants?: ParticipantStore;
	/** F7: verifies participant tokens (only `secret` is needed to verify). */
	participantToken?: { secret: string; ttlSeconds: number };
	/** F19: reads the screen a paired projector's `presenter:watch` acks with. */
	screens?: object;
};

export type LiveSessionStoreOptions = { newJoinCode?: () => string };

export type SessionsRouterOptions = {
	sessions: LiveSessionStore;
	events: SessionEvents;
	/** F8: for GET /:sessionId/questions/:questionId/results (see tests/support/responses.ts). */
	responses?: ResponseStore;
	resultsQueue?: ResultsQueue;
	/** F19: the screen service and the presenter store (see tests/support/presenters.ts). */
	screens?: object;
	presenters?: PresenterStore;
};

/** F19: the presenter store, the screen service and the presenters router a replica serves projectors with. */
export type PresenterReplicaOptions = {
	presenters: PresenterStore;
	screens: object;
	createPresentersRouter(options: PresentersRouterOptions): Router;
};

export type LiveSessionSeams = {
	createLiveSessionStore(db: NodePgDatabase<typeof schema>, options?: LiveSessionStoreOptions): LiveSessionStore;
	createCollectionSessionsRouter(options: { sessions: LiveSessionStore }): Router;
	createSessionsRouter(options: SessionsRouterOptions): Router;
	createRealtime(options: RealtimeOptions): Realtime;
};

/** Why each seam module failed to load, if it did. */
export const seamLoadErrors: Record<string, string> = {};

async function load(path: string): Promise<Record<string, unknown>> {
	try {
		return (await import(/* @vite-ignore */ path)) as Record<string, unknown>;
	} catch (error) {
		seamLoadErrors[path] = String(error);
		return {};
	}
}

function pick<T>(module: Record<string, unknown>, name: string, path: string, fallback: T): T {
	if (typeof module[name] === "function") {
		return module[name] as T;
	}
	seamLoadErrors[`${path}#${name}`] ??= `${path} does not export a function ${name}`;
	return fallback;
}

const STORE_PATH = "../../src/services/live-sessions";
const ROUTES_PATH = "../../src/routes/sessions";
const REALTIME_PATH = "../../src/realtime";

/**
 * The F6 seams, or stand-ins that do nothing (no routes, no Socket.IO) for
 * any that do not exist yet, so the tests fail on behaviour.
 */
export async function loadLiveSessionSeams(): Promise<LiveSessionSeams> {
	const [store, routes, realtime] = await Promise.all([load(STORE_PATH), load(ROUTES_PATH), load(REALTIME_PATH)]);
	return {
		createLiveSessionStore: pick(store, "createLiveSessionStore", STORE_PATH, () => ({})),
		createCollectionSessionsRouter: pick(routes, "createCollectionSessionsRouter", ROUTES_PATH, () => emptyRouter()),
		createSessionsRouter: pick(routes, "createSessionsRouter", ROUTES_PATH, () => emptyRouter()),
		createRealtime: pick(realtime, "createRealtime", REALTIME_PATH, () => ({
			attach: () => undefined,
			sessionChanged: () => undefined,
			close: async () => undefined,
		})),
	};
}

/** Fails with the reasons any seam did not load: one clear failure instead of many puzzling ones. */
export function seamProblems(): string[] {
	return Object.entries(seamLoadErrors).map(([where, why]) => `${where}: ${why}`);
}

/** How long a test socket waits to connect, for an ack or for a push. */
const SOCKET_WAIT_MS = 4000;

export const JOIN_CODE_PATTERN = new RegExp(`^[${JOIN_CODE_ALPHABET}]{${JOIN_CODE_LENGTH}}$`);

/** A random join code in the contract's alphabet, for seeding rows. */
export function randomJoinCode(): string {
	const bytes = randomBytes(JOIN_CODE_LENGTH);
	return [...bytes].map((byte) => JOIN_CODE_ALPHABET[byte % JOIN_CODE_ALPHABET.length]).join("");
}

export type ReplicaOptions = {
	postgres: Postgres;
	redisUrl: string;
	keyPrefix: string;
	oidc: FakeOidc;
	seams: LiveSessionSeams;
	/** Valkey connections the replica opens, for the caller to quit. */
	connections: Redis[];
	/** Passed to createLiveSessionStore. */
	store?: LiveSessionStoreOptions;
	/** Give Socket.IO the Redis adapter (true) or the in-memory one (false). */
	realtimeRedis?: boolean;
	/** Later features' routers, mounted after the session routers. */
	routers?: ApiRouter[];
	/** Passed to createApp; default false. */
	trustProxy?: number | false;
	/**
	 * F7: with them, the replica mounts the participants router at
	 * /api/participants and gives createRealtime the same participant store
	 * and TEST_PARTICIPANT_TOKEN.
	 */
	participants?: ParticipantSeams;
	/** F8: passed to createSessionsRouter with `sessions` and `events`. */
	results?: { responses: ResponseStore; resultsQueue: ResultsQueue };
	/** F12: the checker facade the questions router checks accepted answers through. */
	checkers?: CheckerFacade;
	/**
	 * F19: with it, the replica mounts the presenters router at
	 * /api/presenters, gives the sessions router the store and the screens,
	 * and gives createRealtime the screens and TEST_PARTICIPANT_TOKEN.
	 */
	presenter?: PresenterReplicaOptions;
	/**
	 * F18: further options for the participants router and the sessions
	 * router, given the replica's realtime, merged over the ones above.
	 */
	participantsRouterOptions?: (realtime: Realtime) => object;
	sessionsRouterOptions?: (realtime: Realtime) => object;
};

export type Replica = {
	app: Express;
	server: Server;
	/** http://127.0.0.1:port */
	url: string;
	realtime: Realtime;
	close(): Promise<void>;
};

/**
 * One API replica as src/index.ts will build it: Valkey-backed sign-in, the
 * Postgres stores, the collections, questions and session routers, and
 * Socket.IO attached to its own listening http server.
 */
export async function startReplica(options: ReplicaOptions): Promise<Replica> {
	const { postgres, redisUrl, keyPrefix, oidc, seams } = options;
	const redis = createRequestRedisConnection(redisUrl, "acceptance");
	options.connections.push(redis);
	const auth = createAuthService({
		users: createUserStore(postgres.db),
		sessions: createRedisSessionStore(redis, { ttlSeconds: 600, keyPrefix }),
		flows: createRedisSignInFlowStore(redis, { keyPrefix }),
		oidc,
		limiter: createRedisRateLimiter(redis),
		limits: DEFAULT_LIMITS,
		keyPrefix,
	});
	const sessions = seams.createLiveSessionStore(postgres.db, options.store);
	const participants = options.participants?.createParticipantStore(postgres.db);
	const presenter = options.presenter;
	const realtime = seams.createRealtime({
		auth,
		cookie: TEST_COOKIE,
		sessions,
		redisUrl: options.realtimeRedis ? redisUrl : undefined,
		...(participants ? { participants, participantToken: TEST_PARTICIPANT_TOKEN } : {}),
		...(presenter ? { screens: presenter.screens, participantToken: TEST_PARTICIPANT_TOKEN } : {}),
	});
	const presenterRouters: ApiRouter[] = presenter
		? [
				{
					path: "/api/presenters",
					router: presenter.createPresentersRouter({
						presenters: presenter.presenters,
						screens: presenter.screens,
						limiter: createRedisRateLimiter(redis),
						limits: { joinMaxPerIp: 1000, joinWindowSeconds: 300 },
						participantToken: TEST_PARTICIPANT_TOKEN,
						cookie: { secure: false },
						keyPrefix,
					}),
				},
			]
		: [];
	const participantRouters: ApiRouter[] =
		options.participants && participants
			? [
					{
						path: "/api/participants",
						router: options.participants.createParticipantsRouter({
							participants,
							limiter: createRedisRateLimiter(redis),
							limits: { joinMaxPerIp: 1000, joinWindowSeconds: 300 },
							participantToken: TEST_PARTICIPANT_TOKEN,
							cookie: { secure: false },
							keyPrefix,
							...options.participantsRouterOptions?.(realtime),
						} as Parameters<ParticipantSeams["createParticipantsRouter"]>[0]),
					},
				]
			: [];
	const app = createApp({
		health: async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } }),
		auth,
		cookie: TEST_COOKIE,
		routers: [
			{ path: "/api/collections", router: createCollectionsRouter({ collections: createCollectionStore(postgres.db) }) },
			{
				path: "/api/collections/:collectionId/questions",
				router: createQuestionsRouter(questionsRouterOptions(createQuestionStore(postgres.db), options.checkers)),
			},
			{
				path: "/api/collections/:collectionId/sessions",
				router: seams.createCollectionSessionsRouter({ sessions }),
			},
			{
				path: "/api/sessions",
				router: seams.createSessionsRouter({
					sessions,
					events: realtime,
					...options.results,
					...(presenter ? { screens: presenter.screens, presenters: presenter.presenters } : {}),
					...options.sessionsRouterOptions?.(realtime),
				} as SessionsRouterOptions),
			},
			...participantRouters,
			...presenterRouters,
			...(options.routers ?? []),
		],
		trustProxy: options.trustProxy ?? false,
		errors: { log: () => undefined },
	});
	return listen(app, realtime);
}

/** Serves `app` with `realtime` attached on 127.0.0.1 and an ephemeral port. */
export async function listen(app: Express, realtime: Realtime): Promise<Replica> {
	const server = createServer(app);
	realtime.attach(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		app,
		server,
		url: `http://127.0.0.1:${port}`,
		realtime,
		async close() {
			await realtime.close();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

export type SessionSocket = Socket<SessionServerToClientEvents, SessionClientToServerEvents>;

export type Watcher = {
	socket: SessionSocket;
	/** Every session:state received, in order. */
	states: SessionState[];
	/** Resolves with the next session:state (or rejects after `ms`). */
	nextState(ms?: number): Promise<SessionState>;
	watch(sessionId: unknown, ms?: number): Promise<WatchSessionAck>;
	/** F7: `student:watch`, which has no payload; the participant token names the session. */
	studentWatch(ms?: number): Promise<WatchSessionAck>;
	/** F19: `presenter:watch`, which has no payload; the presenter token names the session. */
	presenterWatch(ms?: number): Promise<PresenterWatchAck>;
	close(): void;
};

export type ConnectOptions = {
	/** `name=value` session cookie; omitted means signed out. */
	cookie?: string;
	/** The Origin header; defaults to the server's own origin. Null sends none. */
	origin?: string | null;
	/** Default: Socket.IO's own (long-polling, then WebSocket). */
	transports?: ("polling" | "websocket")[];
};

/** A Socket.IO client against `url`, not yet connected. */
export function client(url: string, options: ConnectOptions = {}): SessionSocket {
	const headers: Record<string, string> = {};
	if (options.cookie) {
		headers.Cookie = options.cookie;
	}
	const origin = options.origin === undefined ? url : options.origin;
	if (origin !== null) {
		headers.Origin = origin;
	}
	return connect(url, {
		path: "/socket.io",
		autoConnect: false,
		reconnection: false,
		forceNew: true,
		timeout: 3000,
		extraHeaders: headers,
		...(options.transports ? { transports: options.transports } : {}),
	});
}

/** Connects; resolves "connected" or the connect_error's message. */
export function connectResult(socket: SessionSocket, ms = SOCKET_WAIT_MS): Promise<{ connected: true } | { connected: false; error: string }> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			cleanup();
			resolve({ connected: false, error: "timed out" });
		}, ms);
		const onConnect = () => {
			cleanup();
			resolve({ connected: true });
		};
		const onError = (error: Error) => {
			cleanup();
			resolve({ connected: false, error: error.message });
		};
		const cleanup = () => {
			clearTimeout(timer);
			socket.off("connect", onConnect);
			socket.off("connect_error", onError);
		};
		socket.on("connect", onConnect);
		socket.on("connect_error", onError);
		socket.connect();
	});
}

/** A connected watcher, or throws with why it could not connect. */
export async function watcher(url: string, options: ConnectOptions = {}): Promise<Watcher> {
	const socket = client(url, options);
	const states: SessionState[] = [];
	const waiting: ((state: SessionState) => void)[] = [];
	socket.on("session:state", (state) => {
		states.push(state);
		waiting.shift()?.(state);
	});
	const result = await connectResult(socket);
	if (!result.connected) {
		socket.close();
		throw new Error(`watcher: could not connect to ${url}: ${result.error}`);
	}
	return {
		socket,
		states,
		nextState(ms = SOCKET_WAIT_MS) {
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					const index = waiting.indexOf(done);
					if (index !== -1) {
						waiting.splice(index, 1);
					}
					reject(new Error(`no session:state within ${ms}ms`));
				}, ms);
				const done = (state: SessionState) => {
					clearTimeout(timer);
					resolve(state);
				};
				waiting.push(done);
			});
		},
		watch(sessionId, ms = SOCKET_WAIT_MS) {
			return socket.timeout(ms).emitWithAck("session:watch", { sessionId } as never) as Promise<WatchSessionAck>;
		},
		studentWatch(ms = SOCKET_WAIT_MS) {
			return socket.timeout(ms).emitWithAck("student:watch") as Promise<WatchSessionAck>;
		},
		presenterWatch(ms = SOCKET_WAIT_MS) {
			return socket.timeout(ms).emitWithAck("presenter:watch") as Promise<PresenterWatchAck>;
		},
		close: () => {
			socket.close();
		},
	};
}

/** Waits long enough for a broadcast that should not come to have arrived. */
export const quietPeriod = (ms = 400) => new Promise((resolve) => setTimeout(resolve, ms));

/** supertest against a listening replica. */
export const http = (replica: Replica) => request(replica.url);
