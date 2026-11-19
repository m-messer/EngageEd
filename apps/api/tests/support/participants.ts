import { createHmac } from "node:crypto";
import type { Router } from "express";
import { Router as emptyRouter } from "express";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Response } from "supertest";
import type * as schema from "../../src/db/schema";
import type { RateLimiter } from "../../src/services/rate-limit";
import { setCookies } from "./auth";

/*
 * F7 "student join", API slice: the seams the acceptance tests build the API
 * from. The implementation must export exactly these (names and shapes),
 * because the tests wire the app the way src/index.ts will:
 *
 *   // apps/api/src/services/participants.ts
 *   export function createParticipantStore(db: NodePgDatabase<typeof schema>): ParticipantStore;
 *
 *   // apps/api/src/routes/participants.ts
 *   // POST / and GET /me, mounted at /api/participants.
 *   export function createParticipantsRouter(options: {
 *     participants: ParticipantStore;
 *     limiter: RateLimiter;                 // services/rate-limit.ts
 *     // From config.rateLimits: JOIN_MAX_PER_IP joins per JOIN_WINDOW_SECONDS.
 *     limits: { joinMaxPerIp: number; joinWindowSeconds: number };
 *     // From config.participantToken: PARTICIPANT_TOKEN_SECRET and _TTL_SECONDS.
 *     participantToken: { secret: string; ttlSeconds: number };
 *     // Only `secure` matters: it picks __Host-engageed_participant and Secure.
 *     cookie: { secure: boolean };
 *     // Prepended to the limiter's `join:ip:<address>` keys; default "".
 *     keyPrefix?: string;
 *   }): Router;
 *
 * `ParticipantStore` is the implementer's to design: the tests only pass it
 * from createParticipantStore to the router.
 *
 * The modules are loaded dynamically so that, before they exist, each test
 * fails on the behaviour it checks (a 404, no cookie) rather than the whole
 * file failing to import. `participantSeamProblems` says why a module did not
 * load, and every spec has a test that fails with it.
 */

/** Opaque to the tests. */
export type ParticipantStore = { readonly __participantStore?: never } | object;

export type ParticipantsRouterOptions = {
	participants: ParticipantStore;
	limiter: RateLimiter;
	limits: { joinMaxPerIp: number; joinWindowSeconds: number };
	participantToken: { secret: string; ttlSeconds: number };
	cookie: { secure: boolean };
	keyPrefix?: string;
};

export type ParticipantSeams = {
	createParticipantStore(db: NodePgDatabase<typeof schema>): ParticipantStore;
	createParticipantsRouter(options: ParticipantsRouterOptions): Router;
};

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

const STORE_PATH = "../../src/services/participants";
const ROUTES_PATH = "../../src/routes/participants";

/** The F7 seams, or stand-ins (no routes) for any that do not exist yet, so the tests fail on behaviour. */
export async function loadParticipantSeams(): Promise<ParticipantSeams> {
	const [store, routes] = await Promise.all([load(STORE_PATH), load(ROUTES_PATH)]);
	return {
		createParticipantStore: pick(store, "createParticipantStore", STORE_PATH, () => ({})),
		createParticipantsRouter: pick(routes, "createParticipantsRouter", ROUTES_PATH, () => emptyRouter()),
	};
}

export function participantSeamProblems(): string[] {
	return Object.entries(loadErrors).map(([where, why]) => `${where}: ${why}`);
}

/** The config defaults the contract names (PARTICIPANT_TOKEN_SECRET's dev default, 12 hours). */
export const DEV_PARTICIPANT_TOKEN_SECRET = "dev-only-participant-token-secret-not-for-production";
export const TEST_PARTICIPANT_TOKEN = { secret: "acceptance-participant-token-secret-0123456789", ttlSeconds: 43_200 };

export const PARTICIPANT_COOKIE_NAME = "engageed_participant";
export const SECURE_PARTICIPANT_COOKIE_NAME = "__Host-engageed_participant";

export type TokenPayload = { p: string; s: string; e: number };

/**
 * A participant token exactly as ADR-008 defines it:
 * `v1.<base64url JSON payload>.<base64url HMAC-SHA256 of "v1.<payload>">`.
 */
export function mintToken(payload: TokenPayload | Record<string, unknown>, secret: string): string {
	return signRawPayload(JSON.stringify(payload), secret);
}

/** A correctly signed `v1.` token around any payload text, JSON or not. */
export function signRawPayload(raw: string, secret: string): string {
	const body = Buffer.from(raw).toString("base64url");
	const signature = createHmac("sha256", secret).update(`v1.${body}`).digest("base64url");
	return `v1.${body}.${signature}`;
}

/** The payload of a `v1.` token, without checking its signature. */
export function decodeToken(token: string): TokenPayload {
	const [version, body] = token.split(".");
	if (version !== "v1" || !body) {
		throw new Error(`not a v1 participant token: ${token}`);
	}
	return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as TokenPayload;
}

/** The Set-Cookie line for the cookie `name`, if the response set or cleared it. */
export function setCookieLine(res: Response, name: string): string | undefined {
	return setCookies(res).find((line) => line.startsWith(`${name}=`));
}

/** Whether the response cleared the cookie `name` (empty value, expired). */
export function clearedCookie(res: Response, name: string): boolean {
	const line = setCookieLine(res, name);
	if (!line || !line.startsWith(`${name}=;`)) {
		return false;
	}
	const expires = /;\s*Expires=([^;]+)/i.exec(line)?.[1];
	const maxAge = /;\s*Max-Age=(-?\d+)/i.exec(line)?.[1];
	return (maxAge !== undefined && Number(maxAge) <= 0) || (expires !== undefined && Date.parse(expires) <= Date.now());
}

/** The participant cookie's value from the response, if it set one. */
export function participantToken(res: Response, name = PARTICIPANT_COOKIE_NAME): string | undefined {
	const line = setCookieLine(res, name);
	const value = line?.split(";")[0].slice(name.length + 1);
	return value ? value : undefined;
}
