import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { pgTable, timestamp, uuid } from "drizzle-orm/pg-core";
import { Router as emptyRouter, type Router } from "express";
import type { Redis } from "ioredis";
import request from "supertest";
import { presenterCodeResponseSchema } from "@engageed/shared";
import { schema } from "@engageed/db";
import type { RateLimiter } from "../../src/services/rate-limit";
import { participantToken } from "./participants";

/*
 * F19 "presenter view", slice presenter-pairing (ADR-017): the seams the
 * acceptance tests pair a projector through. The implementation must export
 * exactly these names and shapes.
 *
 * apps/api/src/services/presenter-tokens.ts exports signPresenterToken and
 * verifyPresenterToken, shaped as signParticipantToken and
 * verifyParticipantToken are, over the claims below. The secret they take is
 * PARTICIPANT_TOKEN_SECRET; the key they sign with is derived from it.
 *
 * apps/api/src/services/presenters.ts exports createPresenterStore, called
 * with the database and the options below: Valkey through a request
 * connection, a prefix for every key it writes, and how long a code lasts
 * (PRESENTER_CODE_TTL_SECONDS when left out). The sessions router takes the
 * store as the option `presenters` and serves POST /:sessionId/presenter-codes
 * from it.
 *
 * apps/api/src/routes/presenters.ts exports createPresentersRouter, mounted
 * at /api/presenters, which serves POST / and GET /me/screen.
 *
 * Each module is loaded dynamically so that, before it exists, each test
 * fails on the behaviour it checks rather than the whole file failing to
 * import; `presenterSeamProblems` says why one did not load.
 */

type Database = NodePgDatabase<typeof schema>;

export type PresenterClaims = { presenterId: string; sessionId: string };

export type PresenterTokenOptions = { secret: string; ttlSeconds: number };

export type PresenterTokenSeams = {
	signPresenterToken(claims: PresenterClaims, options: PresenterTokenOptions, now?: number): string;
	verifyPresenterToken(token: string, secret: string, now?: number): PresenterClaims | undefined;
};

export type PresenterStoreOptions = { redis: Redis; keyPrefix?: string; codeTtlSeconds?: number };

/** Opaque to the tests. */
export type PresenterStore = object;

export type PresentersRouterOptions = {
	presenters: PresenterStore;
	/** The screen service the sessions router serves the owner's screen from. */
	screens: object;
	limiter: RateLimiter;
	/** The join limit's rule: JOIN_MAX_PER_IP pairings per JOIN_WINDOW_SECONDS, per address. */
	limits: { joinMaxPerIp: number; joinWindowSeconds: number };
	/** PARTICIPANT_TOKEN_SECRET and PARTICIPANT_TOKEN_TTL_SECONDS: a presenter token lives as long. */
	participantToken: PresenterTokenOptions;
	cookie: { secure: boolean };
	/** Prepended to the limiter's keys. */
	keyPrefix?: string;
};

export type PresenterSeams = {
	createPresenterStore(db: Database, options: PresenterStoreOptions): PresenterStore;
	createPresentersRouter(options: PresentersRouterOptions): Router;
};

export const PRESENTER_COOKIE_NAME = "engageed_presenter";
export const SECURE_PRESENTER_COOKIE_NAME = "__Host-engageed_presenter";

const TOKENS_PATH = "../../src/services/presenter-tokens";
const STORE_PATH = "../../src/services/presenters";
const ROUTES_PATH = "../../src/routes/presenters";

const loadErrors: Record<string, string> = {};

async function load(path: string): Promise<Record<string, unknown>> {
	try {
		return (await import(/* @vite-ignore */ path)) as Record<string, unknown>;
	} catch (error) {
		loadErrors[path] = String(error);
		return {};
	}
}

function pick<T>(module: Record<string, unknown>, name: string, path: string, fallback: T): T {
	if (typeof module[name] === "function") {
		return module[name] as T;
	}
	loadErrors[`${path}#${name}`] ??= `${path} does not export a function ${name}`;
	return fallback;
}

function missing(name: string): never {
	throw new Error(`${name} is not implemented`);
}

/** The token functions, or stand-ins that throw, so no refusal passes before they exist. */
export async function loadPresenterTokenSeams(): Promise<PresenterTokenSeams> {
	const tokens = await load(TOKENS_PATH);
	return {
		signPresenterToken: pick(tokens, "signPresenterToken", TOKENS_PATH, () => missing("signPresenterToken")),
		verifyPresenterToken: pick(tokens, "verifyPresenterToken", TOKENS_PATH, () => missing("verifyPresenterToken")),
	};
}

/** The store and router, or stand-ins (no routes) for any that do not exist yet. */
export async function loadPresenterSeams(): Promise<PresenterSeams> {
	const [store, routes] = await Promise.all([load(STORE_PATH), load(ROUTES_PATH)]);
	return {
		createPresenterStore: pick(store, "createPresenterStore", STORE_PATH, () => ({})),
		createPresentersRouter: pick(routes, "createPresentersRouter", ROUTES_PATH, () => emptyRouter()),
	};
}

export function presenterSeamProblems(): string[] {
	return Object.entries(loadErrors).map(([where, why]) => `${where}: ${why}`);
}

/** The table ADR-017 names, as the tests expect @engageed/db to declare it; used only for its type. */
function expectedSessionPresenters() {
	return pgTable("session_presenters", {
		id: uuid("id").primaryKey(),
		sessionId: uuid("session_id").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
		revokedAt: timestamp("revoked_at", { withTimezone: true }),
	});
}

export type SessionPresentersTable = ReturnType<typeof expectedSessionPresenters>;

/** `sessionPresenters` from @engageed/db's `schema`, or undefined before it is declared. */
export function sessionPresentersTable(): SessionPresentersTable | undefined {
	const tables = schema as Record<string, unknown>;
	return tables.sessionPresenters as SessionPresentersTable | undefined;
}

/**
 * Pairs a new projector with the owner's live session through the pairing
 * routes of `target` (an app, or a listening replica's URL), and gives its
 * `name=value` presenter cookie. Throws with the response when a step fails.
 */
export async function pairProjector(target: Parameters<typeof request>[0], ownerCookie: string, sessionId: string): Promise<string> {
	const issued = await request(target).post(`/api/sessions/${sessionId}/presenter-codes`).set("Cookie", ownerCookie).send({});
	if (issued.status !== 201) {
		throw new Error(`POST presenter-codes answered ${issued.status}: ${issued.text}`);
	}
	const paired = await request(target).post("/api/presenters").send({ code: presenterCodeResponseSchema.parse(issued.body).code });
	const token = participantToken(paired, PRESENTER_COOKIE_NAME);
	if (paired.status !== 204 || token === undefined) {
		throw new Error(`POST /api/presenters answered ${paired.status} without a presenter cookie: ${paired.text}`);
	}
	return `${PRESENTER_COOKIE_NAME}=${token}`;
}
