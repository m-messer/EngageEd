import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { errorResponseSchema } from "@engageed/shared";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createTestApp } from "../../support/auth";
import { signIn } from "../../support/collections";
import { loadLiveSessionSeams, seamProblems, type LiveSessionSeams } from "../../support/live-sessions";
import { closedPort } from "../../support/services";

// Acceptance tests for F6 "live sessions" that need no services: the seams
// load, every session route is private, and a Postgres outage is a 503 on
// each. The behaviour against a real database is in live-sessions.live.spec.ts.

let seams: LiveSessionSeams;
let postgres: Postgres;

beforeAll(async () => {
	seams = await loadLiveSessionSeams();
	postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
});

afterAll(async () => {
	await postgres?.close();
});

function appOverUnreachablePostgres() {
	const sessions = seams.createLiveSessionStore(postgres.db);
	return createTestApp({
		routers: [
			{ path: "/api/collections/:collectionId/sessions", router: seams.createCollectionSessionsRouter({ sessions }) },
			{ path: "/api/sessions", router: seams.createSessionsRouter({ sessions, events: { sessionChanged: () => undefined } }) },
		],
	});
}

const routes = (collectionId: string, sessionId: string) =>
	[
		["POST", `/api/collections/${collectionId}/sessions`, {}],
		["GET", `/api/sessions/${sessionId}`, undefined],
		["PUT", `/api/sessions/${sessionId}/current-question`, { questionId: randomUUID() }],
		["PUT", `/api/sessions/${sessionId}/current-question`, { questionId: null }],
		["POST", `/api/sessions/${sessionId}/end`, {}],
	] as const;

function send(app: Parameters<typeof request>[0], method: string, path: string, body: object | undefined, cookie?: string) {
	const verb = method.toLowerCase() as "get" | "post" | "put";
	const req = request(app)[verb](path);
	if (cookie) {
		req.set("Cookie", cookie);
	}
	return body === undefined ? req : req.send(body);
}

describe("F6 seams", () => {
	it("load: services/live-sessions, routes/sessions and realtime export what tests/support/live-sessions.ts documents", () => {
		expect(seamProblems()).toEqual([]);
	});
});

describe("rule 12: a Postgres outage", () => {
	it("answers 503 { error } on every session route", async () => {
		const { app, oidc } = appOverUnreachablePostgres();
		const ada = await signIn(app, oidc, "Ada");

		for (const [method, path, body] of routes(randomUUID(), randomUUID())) {
			const res = await send(app, method, path, body, ada.cookie);
			expect(res.status, `${method} ${path}: ${res.text}`).toBe(503);
			expect(errorResponseSchema.strict().safeParse(res.body).success, res.text).toBe(true);
		}
	});
});

describe("every session route is private", () => {
	it("answers 401 { error } to a signed-out request", async () => {
		const { app } = appOverUnreachablePostgres();

		for (const [method, path, body] of routes(randomUUID(), randomUUID())) {
			const res = await send(app, method, path, body);
			expect(res.status, `${method} ${path}`).toBe(401);
			expect(res.body).toEqual({ error: "Not signed in." });
		}
	});
});
