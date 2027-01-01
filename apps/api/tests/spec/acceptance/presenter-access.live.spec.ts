import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Express } from "express";
import type { Redis } from "ioredis";
import request, { type Response } from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createQuestionRegistry } from "@engageed/plugin-sdk";
import { mcqServerPlugin } from "@engageed/plugins";
import {
	collectionResponseSchema,
	errorResponseSchema,
	INVALID_PRESENTER_CODE,
	PRESENTER_SOCKET_ERRORS,
	presenterCodeResponseSchema,
	presenterCountResponseSchema,
	presenterScreenResponseSchema,
	type Session,
	sessionResponseSchema,
} from "@engageed/shared";
import { MOUNT_PATH } from "../../../src/app";
import { PUBLIC_API_ROUTES } from "../../../src/middleware/auth";
import { SESSION_NOT_FOUND } from "../../../src/routes/sessions";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { createRequestRedisConnection } from "../../../src/services/redis";
import { createMemoryRateLimiter, setCookies } from "../../support/auth";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { PARTICIPANT_COOKIE_NAME, participantToken, TEST_PARTICIPANT_TOKEN } from "../../support/participants";
import { createPluginApp } from "../../support/plugins";
import { loadPresenterScreenSeam } from "../../support/presenter-screen";
import { loadPresenterSeams, PRESENTER_COOKIE_NAME, sessionPresentersTable } from "../../support/presenters";
import { createQuestion, mcqInput } from "../../support/questions";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// Acceptance tests for F19 "presenter view", slice presenter-access (criteria
// 7 and 8 as the HTTP routes serve them), written from ADR-017 and
// packages/shared/src/presenters.ts before any implementation. The owner
// disconnects every projector paired with a session at once with
// DELETE /api/sessions/:sessionId/presenters, and reads how many are paired
// with GET /api/sessions/:sessionId/presenters. A presenter cookie reaches
// nothing but the presenter routes. Sockets are slice presenter-realtime's.
// Skipped when Postgres or Valkey does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("presenter access acceptance (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

const NOT_SIGNED_IN = "Not signed in.";
const NOT_PAIRED = PRESENTER_SOCKET_ERRORS.notPaired;

function expectJsonError(res: Response, status: number, message?: string) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
	if (message !== undefined) {
		expect(res.body.error).toBe(message);
	}
}

/** Status, type and body of a response, for proving two refusals are the same. */
const snapshot = (res: Response) => ({ status: res.status, type: res.type, body: res.text });

/** The session_presenters row id a presenter cookie's token names. */
const presenterIdOf = (cookie: string) => (JSON.parse(Buffer.from(cookie.split(".")[1], "base64url").toString("utf8")) as { r: string }).r;

type Layer = {
	handle: { stack?: Layer[]; [MOUNT_PATH]?: string };
	route?: { path: string; methods: Record<string, boolean> };
};

/** Every route of the app's routers as "METHOD /full/path", as the route audit walks them, without a trailing slash. */
function routesOf(app: Express): string[] {
	const found: string[] = [];
	for (const layer of (app as unknown as { router: { stack: Layer[] } }).router.stack) {
		const prefix = layer.handle[MOUNT_PATH];
		for (const inner of layer.handle.stack ?? []) {
			if (prefix === undefined || inner.route === undefined) {
				continue;
			}
			for (const method of Object.keys(inner.route.methods)) {
				const path = `${prefix}${inner.route.path}`;
				found.push(`${method.toUpperCase()} ${path.endsWith("/") ? path.slice(0, -1) : path}`);
			}
		}
	}
	return found;
}

describe.skipIf(!reachable)("presenter access acceptance against live Postgres and Valkey", () => {
	const keyPrefix = `engageed:acceptance-access:${randomBytes(4).toString("hex")}:`;
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let redis: Redis;
	let app: Express;
	let ada: SignedInInstructor;
	let bob: SignedInInstructor;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = createRequestRedisConnection(redisUrl, "acceptance-presenter-access");
		const seams = await loadPresenterSeams();
		const createScreens = await loadPresenterScreenSeam();
		const presenters = seams.createPresenterStore(postgres.db, { redis, keyPrefix });
		const screensOver = (shared: Parameters<NonNullable<Parameters<typeof createPluginApp>[0]["routers"]>>[0]) =>
			createScreens?.(shared.db, { registry: shared.registry, resultsQueue: shared.resultsQueue, log: shared.log }) ?? {};
		const built = createPluginApp({
			postgres,
			registry: createQuestionRegistry([mcqServerPlugin]),
			sessionsRouter: (shared) => ({ screens: screensOver(shared), presenters }),
			routers: (shared) => [
				{
					path: "/api/presenters",
					router: seams.createPresentersRouter({
						presenters,
						screens: screensOver(shared),
						limiter: createMemoryRateLimiter(),
						limits: { joinMaxPerIp: 1000, joinWindowSeconds: 300 },
						participantToken: TEST_PARTICIPANT_TOKEN,
						cookie: { secure: false },
						keyPrefix,
					}),
				},
			],
		});
		app = built.app;
		ada = await signIn(app, built.oidc, "Ada");
		bob = await signIn(app, built.oidc, "Bob");
	});

	afterAll(async () => {
		const keys = redis ? await redis.keys(`${keyPrefix}*`) : [];
		if (keys.length > 0) {
			await redis.del(...keys);
		}
		await redis?.quit();
		await postgres?.close();
		await database?.drop();
	});

	const send = (method: "get" | "post" | "put" | "delete", path: string, cookie?: string, body?: unknown) => {
		const req = request(app)[method](path);
		if (cookie !== undefined) {
			req.set("Cookie", cookie);
		}
		return method === "get" ? req : req.set("Content-Type", "application/json").send((body ?? {}) as object);
	};
	const presentersPath = (sessionId: string) => `/api/sessions/${sessionId}/presenters`;
	const disconnect = (sessionId: string, who: SignedInInstructor = ada, body: unknown = {}) => send("delete", presentersPath(sessionId), who.cookie, body);
	const count = (sessionId: string, who: SignedInInstructor = ada) => send("get", presentersPath(sessionId), who.cookie);
	const presenterScreen = (cookie?: string) => send("get", "/api/presenters/me/screen", cookie);

	/** A live session of a new collection of Ada's with one MCQ, on screen, and the ids the routes take. */
	async function liveSession(): Promise<{ session: Session; collectionId: string; questionId: string }> {
		const collection = await send("post", "/api/collections", ada.cookie, { title: "Week 12" });
		const collectionId = collectionResponseSchema.parse(collection.body).collection.id;
		const question = await createQuestion(app, ada, collectionId, mcqInput("Which is a vector?"));
		const started = await send("post", `/api/collections/${collectionId}/sessions`, ada.cookie);
		expect(started.status, started.text).toBe(201);
		const sessionId = sessionResponseSchema.parse(started.body).session.id;
		const opened = await send("put", `/api/sessions/${sessionId}/current-question`, ada.cookie, { questionId: question.id });
		expect(opened.status, opened.text).toBe(200);
		return { session: sessionResponseSchema.parse(opened.body).session, collectionId, questionId: question.id };
	}

	/** A paired projector's `name=value` presenter cookie. */
	async function paired(sessionId: string): Promise<string> {
		const issued = await send("post", `/api/sessions/${sessionId}/presenter-codes`, ada.cookie);
		expect(issued.status, issued.text).toBe(201);
		const res = await send("post", "/api/presenters", undefined, { code: presenterCodeResponseSchema.parse(issued.body).code });
		expect(res.status, res.text).toBe(204);
		return `${PRESENTER_COOKIE_NAME}=${participantToken(res, PRESENTER_COOKIE_NAME)}`;
	}

	async function rowsOf(sessionId: string) {
		const table = sessionPresentersTable();
		expect(table, "@engageed/db exports schema.sessionPresenters").toBeDefined();
		if (table === undefined) {
			return [];
		}
		return postgres.db.select().from(table).where(eq(table.sessionId, sessionId));
	}

	/** Each row's revoked_at, by id, in milliseconds or null. */
	const revocations = async (sessionId: string) =>
		Object.fromEntries((await rowsOf(sessionId)).map((row) => [row.id, row.revokedAt?.getTime() ?? null]));

	async function expectCount(sessionId: string, expected: number) {
		const res = await count(sessionId);
		expect(res.status, res.text).toBe(200);
		expect(presenterCountResponseSchema.strict().parse(res.body)).toEqual({ count: expected });
	}

	describe("criterion 7: DELETE /api/sessions/:sessionId/presenters", () => {
		it("gives the owner 204, not to be stored, revokes every row of the session, and refuses each old cookie after; another session's projector keeps working", async () => {
			const { session } = await liveSession();
			const neighbour = (await liveSession()).session;
			const cookies = [await paired(session.id), await paired(session.id)];
			const neighbours = await paired(neighbour.id);
			const before = Date.now();

			const res = await disconnect(session.id);

			expect(res.status, res.text).toBe(204);
			expect(res.text).toBe("");
			expect(res.headers["cache-control"]).toBe("no-store");
			const rows = await rowsOf(session.id);
			expect(rows).toHaveLength(2);
			for (const row of rows) {
				expect(row.revokedAt, row.id).not.toBeNull();
				expect(row.revokedAt?.getTime() ?? 0).toBeGreaterThanOrEqual(before - 5_000);
			}
			for (const cookie of cookies) {
				expectJsonError(await presenterScreen(cookie), 401, NOT_PAIRED);
			}
			expect((await presenterScreen(neighbours)).status).toBe(200);
			expect((await rowsOf(neighbour.id)).map((row) => row.revokedAt)).toEqual([null]);
		});

		it("lets a new code pair again after a disconnect", async () => {
			const { session } = await liveSession();
			const old = await paired(session.id);
			expect((await disconnect(session.id)).status).toBe(204);

			const fresh = await paired(session.id);

			expect((await presenterScreen(fresh)).status).toBe(200);
			expectJsonError(await presenterScreen(old), 401, NOT_PAIRED);
			expect((await rowsOf(session.id)).filter((row) => row.revokedAt === null).map((row) => row.id)).toEqual([presenterIdOf(fresh)]);
		});

		it("keeps the original revoked_at of a row already revoked, and a second disconnect is 204 and changes nothing", async () => {
			const table = sessionPresentersTable();
			expect(table, "@engageed/db exports schema.sessionPresenters").toBeDefined();
			const { session } = await liveSession();
			const earlier = await paired(session.id);
			await paired(session.id);
			const long = new Date("2026-06-01T09:00:00.000Z");
			if (table === undefined) {
				return;
			}
			await postgres.db.update(table).set({ revokedAt: long }).where(eq(table.id, presenterIdOf(earlier)));

			expect((await disconnect(session.id)).status).toBe(204);
			const after = await revocations(session.id);
			expect(after[presenterIdOf(earlier)]).toBe(long.getTime());
			expect(Object.values(after).every((time) => time !== null), JSON.stringify(after)).toBe(true);

			expect((await disconnect(session.id)).status).toBe(204);
			expect(await revocations(session.id)).toEqual(after);
		});

		it("answers another instructor's session, an unknown one and a non-UUID with the same 404, and leaves the owner's projectors paired", async () => {
			const { session } = await liveSession();
			const cookie = await paired(session.id);

			const bobs = await disconnect(session.id, bob);
			const unknown = await disconnect(randomUUID());
			const notUuid = await disconnect("not-a-uuid");

			expectJsonError(bobs, 404, SESSION_NOT_FOUND);
			expect(snapshot(unknown)).toEqual(snapshot(bobs));
			expect(snapshot(notUuid)).toEqual(snapshot(bobs));
			expect((await rowsOf(session.id)).map((row) => row.revokedAt)).toEqual([null]);
			expect((await presenterScreen(cookie)).status).toBe(200);
		});

		it("still lets the owner disconnect once the session has ended", async () => {
			const { session } = await liveSession();
			const cookie = await paired(session.id);
			expect((await send("post", `/api/sessions/${session.id}/end`, ada.cookie)).status).toBe(200);

			expect((await disconnect(session.id)).status).toBe(204);

			expect((await rowsOf(session.id)).every((row) => row.revokedAt !== null)).toBe(true);
			expectJsonError(await presenterScreen(cookie), 401, NOT_PAIRED);
		});

		it("refuses a body other than {}, a signed-out caller, a presenter cookie alone and a non-JSON body, revoking nothing, then serves the owner", async () => {
			const { session } = await liveSession();
			const cookie = await paired(session.id);

			expectJsonError(await disconnect(session.id, ada, { all: true }), 400);
			expectJsonError(await send("delete", presentersPath(session.id)), 401, NOT_SIGNED_IN);
			expectJsonError(await send("delete", presentersPath(session.id), cookie), 401, NOT_SIGNED_IN);
			const text = await request(app).delete(presentersPath(session.id)).set("Cookie", ada.cookie).set("Content-Type", "text/plain").send("{}");
			expectJsonError(text, 415);
			expect((await rowsOf(session.id)).map((row) => row.revokedAt)).toEqual([null]);

			expect((await disconnect(session.id)).status).toBe(204);
		});
	});

	describe("criterion 7: GET /api/sessions/:sessionId/presenters", () => {
		it("counts the session's unrevoked projectors for the owner, not to be stored: 0, then 2, never another session's, then 0 after a disconnect", async () => {
			const { session } = await liveSession();
			const neighbour = (await liveSession()).session;
			await expectCount(session.id, 0);
			expect((await count(session.id)).headers["cache-control"]).toBe("no-store");

			await paired(session.id);
			await paired(session.id);
			await paired(neighbour.id);
			await expectCount(session.id, 2);

			expect((await disconnect(session.id)).status).toBe(204);
			await expectCount(session.id, 0);
			await expectCount(neighbour.id, 1);
		});

		it("leaves out a row revoked on its own", async () => {
			const table = sessionPresentersTable();
			expect(table, "@engageed/db exports schema.sessionPresenters").toBeDefined();
			const { session } = await liveSession();
			const revoked = await paired(session.id);
			await paired(session.id);
			if (table === undefined) {
				return;
			}
			await postgres.db.update(table).set({ revokedAt: new Date() }).where(eq(table.id, presenterIdOf(revoked)));

			await expectCount(session.id, 1);
		});

		it("answers another instructor, an unknown session and a non-UUID with the owner-only 404, and signed out or a presenter cookie with 401", async () => {
			const { session } = await liveSession();
			const cookie = await paired(session.id);

			const bobs = await count(session.id, bob);
			expectJsonError(bobs, 404, SESSION_NOT_FOUND);
			expect(snapshot(await count(randomUUID()))).toEqual(snapshot(bobs));
			expect(snapshot(await count("not-a-uuid"))).toEqual(snapshot(bobs));
			expectJsonError(await send("get", presentersPath(session.id)), 401, NOT_SIGNED_IN);
			expectJsonError(await send("get", presentersPath(session.id), cookie), 401, NOT_SIGNED_IN);
			await expectCount(session.id, 1);
		});
	});

	describe("criterion 8: what each token reaches", () => {
		it("refuses a presenter cookie alone on every private /api route and every participant token route, the new ones included", async () => {
			const { session, collectionId, questionId } = await liveSession();
			const cookie = await paired(session.id);
			const token = cookie.slice(PRESENTER_COOKIE_NAME.length + 1);
			const routes = routesOf(app);
			expect(routes).toEqual(expect.arrayContaining([`DELETE /api/sessions/:sessionId/presenters`, `GET /api/sessions/:sessionId/presenters`]));
			const values: Record<string, string> = { sessionId: session.id, collectionId, id: collectionId, questionId };
			const fill = (path: string) =>
				path
					.split("/")
					.map((segment) => (segment.startsWith(":") ? (values[segment.slice(1)] ?? "x") : segment))
					.join("/");
			const bodies: Record<string, unknown> = {
				"PUT /api/participants/me/response": { questionId, answer: { type: mcqServerPlugin.manifest.id, optionIds: [randomUUID()] } },
				"POST /api/participants/me/preview": { questionId, latex: "x" },
			};

			const checked: string[] = [];
			for (const route of routes) {
				const [method, path] = route.split(" ");
				const participantRoute = path.startsWith("/api/participants/me");
				if (!path.startsWith("/api/") || (PUBLIC_API_ROUTES.includes(route) && !participantRoute)) {
					continue;
				}
				const verb = method.toLowerCase() as "get" | "post" | "put" | "delete";
				const cookies = participantRoute ? [cookie, `${PARTICIPANT_COOKIE_NAME}=${token}`] : [cookie];
				for (const sent of cookies) {
					const res = await send(verb, fill(path), sent, bodies[route]);
					expect(res.status, `${route} with ${sent.split("=")[0]}: ${res.text}`).toBe(401);
					if (!participantRoute) {
						expect(res.body, route).toEqual({ error: NOT_SIGNED_IN });
					}
				}
				checked.push(route);
			}
			expect(checked.length, checked.join("\n")).toBeGreaterThan(25);
			expect((await presenterScreen(cookie)).status).toBe(200);
		});

		it("refuses a participant's cookie and an instructor's session on the presenter routes: no screen, and no pairing without a code", async () => {
			const { session } = await liveSession();
			const joined = await send("post", "/api/participants", undefined, { joinCode: session.joinCode, displayName: "Sam" });
			expect(joined.status, joined.text).toBe(201);
			const participant = participantToken(joined) ?? "";

			for (const cookie of [`${PARTICIPANT_COOKIE_NAME}=${participant}`, `${PRESENTER_COOKIE_NAME}=${participant}`, ada.cookie]) {
				expectJsonError(await presenterScreen(cookie), 401, NOT_PAIRED);
				const pairing = await send("post", "/api/presenters", cookie, { code: "ABCD-EFGH" });
				expectJsonError(pairing, 400, INVALID_PRESENTER_CODE);
				expect(setCookies(pairing).filter((line) => line.includes("presenter"))).toEqual([]);
			}
			await expectCount(session.id, 0);
		});

		it("answers instructor B 404 on A's session for codes, the screen, results shown, disconnecting and the count, leaving A's projector as it was", async () => {
			const { session, questionId } = await liveSession();
			const cookie = await paired(session.id);
			const screenBefore = presenterScreenResponseSchema.parse((await presenterScreen(cookie)).body).screen;
			const unknown = await send("get", `/api/sessions/${randomUUID()}/screen`, ada.cookie);
			expectJsonError(unknown, 404, SESSION_NOT_FOUND);

			const attempts: [string, Promise<Response>][] = [
				["codes", send("post", `/api/sessions/${session.id}/presenter-codes`, bob.cookie)],
				["screen", send("get", `/api/sessions/${session.id}/screen`, bob.cookie)],
				["results shown", send("put", `/api/sessions/${session.id}/results-shown`, bob.cookie, { questionId, shown: true })],
				["disconnect", disconnect(session.id, bob)],
				["count", count(session.id, bob)],
			];
			for (const [name, attempt] of attempts) {
				const res = await attempt;
				expect(snapshot(res), name).toEqual(snapshot(unknown));
			}

			const screenAfter = presenterScreenResponseSchema.parse((await presenterScreen(cookie)).body).screen;
			expect(screenAfter.question?.resultsShown).toBe(false);
			expect(screenAfter).toEqual(screenBefore);
			expect((await rowsOf(session.id)).map((row) => row.revokedAt)).toEqual([null]);
			await expectCount(session.id, 1);
		});
	});
});
