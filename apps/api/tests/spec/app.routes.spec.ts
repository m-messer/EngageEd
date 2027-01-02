import { describe, expect, it } from "vitest";
import { Router } from "express";
import request from "supertest";
import { MOUNT_PATH, createApp } from "../../src/app";
import { instructorHandler, PUBLIC_API_ROUTES } from "../../src/middleware/auth";
import { createCollectionsRouter } from "../../src/routes/collections";
import { createQuestionsRouter } from "../../src/routes/questions";
import { createSessionsRouter } from "../../src/routes/sessions";
import { createMemoryRateLimiter, createTestApp, signIn, TEST_COOKIE, unusedAuth } from "../support/auth";
import { unusedCollections } from "../support/collections";
import { loadParticipantSeams, TEST_PARTICIPANT_TOKEN } from "../support/participants";
import { loadPresenterSeams } from "../support/presenters";
import { unusedQuestions } from "../support/questions";
import { TEST_RESPONSE_LIMITS, unusedResultsQueue } from "../support/responses";

/**
 * The /api routes anyone may call without signing in. Changing this list is a
 * security decision: it must match PUBLIC_API_ROUTES in middleware/auth.ts.
 */
/**
 * F18: the participant routes a student asks, lists and withdraws audience
 * questions with, which take the participant token and never a sign-in. They
 * join the allow-list above in a commit of their own; until then, the test
 * that expects them public fails.
 */
const QA_PARTICIPANT_ROUTES = ["POST /api/participants/me/qa", "GET /api/participants/me/qa", "DELETE /api/participants/me/qa"];

const ALLOWED_PUBLIC = [
	"GET /api/auth/login",
	"GET /api/auth/callback",
	"POST /api/auth/logout",
	// F7: students join a session and read who they are with a participant token, never a sign-in.
	"POST /api/participants",
	"GET /api/participants/me",
	// F8: students read the open question and answer it with the same participant token.
	"GET /api/participants/me/question",
	"PUT /api/participants/me/response",
	// F13: ... and ask how the open question's checker reads the maths they are typing (ADR-014).
	"POST /api/participants/me/preview",
	// F18: ... and ask, list and withdraw their audience questions with the same participant token.
	"POST /api/participants/me/qa",
	"GET /api/participants/me/qa",
	"DELETE /api/participants/me/qa",
	// F15: anyone's browser lists the installed plugins, as students never sign in and a plugin's browser code holds no secret (ADR-016).
	"GET /api/plugins",
	// F19: a projector pairs with a single-use code and reads its session's screen with the presenter token, never a sign-in (ADR-017).
	"POST /api/presenters",
	"GET /api/presenters/me/screen",
];

type Layer = {
	name: string;
	handle: { stack?: Layer[]; [MOUNT_PATH]?: string };
	route?: { path: string; methods: Record<string, boolean> };
	match(path: string): boolean;
};

/** A later feature's router, as F4 onwards will pass them to createApp. */
function thingsRouter() {
	const router = Router();
	router.get(
		"/",
		instructorHandler((req, res) => {
			res.json({ ownerId: req.instructor.id });
		}),
	);
	router.post(
		"/:id/archive",
		instructorHandler((req, res) => {
			res.json({ ownerId: req.instructor.id, id: req.params.id });
		}),
	);
	return router;
}

// Loaded dynamically so that, before it exists, the audit fails on the missing routes, not on an import.
const participantSeams = await loadParticipantSeams();
const presenterSeams = await loadPresenterSeams();

const app = createApp({
	health: async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } }),
	auth: unusedAuth,
	cookie: TEST_COOKIE,
	routers: [
		{ path: "/api/things", router: thingsRouter() },
		{ path: "/api/collections", router: createCollectionsRouter({ collections: unusedCollections }) },
		{ path: "/api/collections/:collectionId/questions", router: createQuestionsRouter({ questions: unusedQuestions }) },
		{
			path: "/api/participants",
			router: participantSeams.createParticipantsRouter({
				participants: {},
				limiter: createMemoryRateLimiter(),
				limits: { joinMaxPerIp: 1000, joinWindowSeconds: 300, ...TEST_RESPONSE_LIMITS },
				participantToken: TEST_PARTICIPANT_TOKEN,
				cookie: TEST_COOKIE,
				responses: {},
				resultsQueue: unusedResultsQueue,
				// F13: never reached, as nobody has a participant token here.
				answerPreviews: {},
				// F18: never reached, for the same reason.
				qa: {},
				events: { toInstructors: () => undefined },
			}),
		},
		{
			path: "/api/sessions",
			// The options F8 adds are passed through; never reached, as nobody signs in here.
			router: (createSessionsRouter as (options: Record<string, unknown>) => Router)({
				sessions: {},
				events: { sessionChanged: () => undefined },
				responses: {},
				resultsQueue: unusedResultsQueue,
				// F18: never reached, as nobody signs in here.
				qa: {},
				// F19: never reached, as nobody signs in here.
				screens: {},
				presenters: {},
			}),
		},
		{
			path: "/api/presenters",
			// F19: never reached past the token check, as nobody has a presenter token here.
			router: presenterSeams.createPresentersRouter({
				presenters: {},
				screens: {},
				limiter: createMemoryRateLimiter(),
				limits: { joinMaxPerIp: 1000, joinWindowSeconds: 300 },
				participantToken: TEST_PARTICIPANT_TOKEN,
				cookie: TEST_COOKIE,
			}),
		},
	],
	// F15: as src/index.ts gives it, so whatever runs a request on one set of plugins is audited too.
	pluginHost: { run: (work) => work() },
	errors: { log: () => undefined },
});
const stack = (app as unknown as { router: { stack: Layer[] } }).router.stack;

/** Every route in the app as "METHOD /full/path", with the index of its top-level layer. */
function routes(): { route: string; index: number }[] {
	const found: { route: string; index: number }[] = [];
	stack.forEach((layer, index) => {
		const add = (prefix: string, route: NonNullable<Layer["route"]>) => {
			for (const method of Object.keys(route.methods)) {
				found.push({ route: `${method.toUpperCase()} ${prefix}${route.path}`, index });
			}
		};
		if (layer.route) {
			add("", layer.route);
		} else if (layer.handle.stack) {
			const prefix = layer.handle[MOUNT_PATH];
			expect(prefix, `a router at layer ${index} was mounted without createApp's mount()`).toBeDefined();
			for (const inner of layer.handle.stack) {
				expect(inner.handle.stack, "nested routers are not audited; mount them through createApp").toBeUndefined();
				if (inner.route) {
					add(prefix ?? "", inner.route);
				}
			}
		}
	});
	return found;
}

describe("the /api route audit", () => {
	const guardIndex = stack.findIndex((layer) => layer.name === "apiGuard");
	const jsonIndex = stack.findIndex((layer) => layer.name === "requireJsonContentType");
	const parserIndex = stack.findIndex((layer) => layer.name === "jsonParser");

	it("has the guard, then the JSON check, on all of /api, and the body parser after both", () => {
		expect(guardIndex).toBeGreaterThan(-1);
		expect(jsonIndex).toBeGreaterThan(guardIndex);
		// The parser is not limited to /api, so it is the only one checked by position.
		expect(parserIndex).toBeGreaterThan(jsonIndex);
		for (const index of [jsonIndex, guardIndex]) {
			expect(stack[index].match("/api/anything/at/all")).toBe(true);
			expect(stack[index].match("/api")).toBe(true);
			expect(stack[index].match("/apix")).toBe(false);
		}
	});

	it("has no /api route or router ahead of the guard", () => {
		for (const layer of stack.slice(0, guardIndex)) {
			expect(layer.handle.stack, `router ${layer.name} is ahead of the guard`).toBeUndefined();
			if (layer.route) {
				expect(layer.route.path.toLowerCase().startsWith("/api"), layer.route.path).toBe(false);
			}
		}
	});

	it("allows exactly the agreed public routes through the guard", () => {
		expect([...PUBLIC_API_ROUTES].sort()).toEqual([...ALLOWED_PUBLIC].sort());
	});

	it("makes the Q&A participant routes public, and no other Q&A route (F18)", () => {
		for (const route of QA_PARTICIPANT_ROUTES) {
			expect(PUBLIC_API_ROUTES, route).toContain(route);
			expect(ALLOWED_PUBLIC, route).toContain(route);
		}
		expect(PUBLIC_API_ROUTES).not.toContain("GET /api/sessions/:sessionId/qa");
		expect(PUBLIC_API_ROUTES).not.toContain("PUT /api/sessions/:sessionId/qa");
	});

	it("finds the routes it is meant to audit", () => {
		expect(routes().map(({ route }) => route)).toEqual(
			expect.arrayContaining([
				"GET /api/auth/login",
				"GET /api/auth/callback",
				"POST /api/auth/logout",
				"GET /api/auth/me",
				"GET /api/things/",
				"POST /api/things/:id/archive",
				"GET /api/collections/",
				"POST /api/collections/",
				"GET /api/collections/:id",
				"PATCH /api/collections/:id",
				"DELETE /api/collections/:id",
				"GET /api/collections/:collectionId/questions/",
				"POST /api/collections/:collectionId/questions/",
				"PUT /api/collections/:collectionId/questions/order",
				"GET /api/collections/:collectionId/questions/:questionId",
				"PUT /api/collections/:collectionId/questions/:questionId",
				"DELETE /api/collections/:collectionId/questions/:questionId",
				"POST /api/participants/",
				"GET /api/participants/me",
				"GET /api/participants/me/question",
				"PUT /api/participants/me/response",
				"POST /api/participants/me/preview",
				"GET /api/sessions/:sessionId",
				"GET /api/sessions/:sessionId/questions/:questionId/results",
				"POST /api/sessions/:sessionId/presenter-codes",
				"GET /api/sessions/:sessionId/presenters",
				"DELETE /api/sessions/:sessionId/presenters",
				"POST /api/presenters/",
				"GET /api/presenters/me/screen",
				// F18: Q&A.
				...QA_PARTICIPANT_ROUTES,
				"PUT /api/sessions/:sessionId/qa",
				"GET /api/sessions/:sessionId/qa",
			]),
		);
	});

	it("answers 401 for every /api route outside the allow-list when no one is signed in", async () => {
		const apiRoutes = routes().filter(({ route }) => route.split(" ")[1].startsWith("/api"));
		expect(apiRoutes.length).toBeGreaterThan(4);

		for (const { route, index } of apiRoutes) {
			expect(index, `${route} is mounted ahead of the guard`).toBeGreaterThan(guardIndex);
			if (ALLOWED_PUBLIC.includes(route)) {
				continue;
			}
			const [method, path] = route.split(" ");
			const res = await request(app)
				[method.toLowerCase() as "get" | "post" | "put" | "patch" | "delete"](path.replace(/:\w+/g, "x"))
				.set("Content-Type", "application/json")
				.send(method === "GET" || method === "HEAD" ? undefined : "{}");
			expect(res.status, route).toBe(401);
			expect(res.body, route).toEqual({ error: "Not signed in." });
		}
	});

	it("also guards an /api path no route matches, and variant spellings of public paths", async () => {
		for (const path of ["/api/nope", "/api/auth/nope", "/api/auth/login", "/api/auth/callback"]) {
			await request(app).post(path).send({}).expect(401);
		}
		for (const path of ["/api/auth/login/", "/API/AUTH/LOGIN", "/api/auth/callback/", "/api/auth/Callback"]) {
			await request(app).get(path).expect(401);
		}
		await request(app).head("/api/auth/login").expect(401);
	});

	it("matches the participant routes exactly too, so other spellings and methods need a session", async () => {
		for (const path of ["/api/participants/", "/API/PARTICIPANTS", "/api/Participants"]) {
			await request(app).post(path).send({}).expect(401);
		}
		for (const path of ["/api/participants/me/", "/API/PARTICIPANTS/ME", "/api/participants/Me"]) {
			await request(app).get(path).expect(401);
		}
		await request(app).get("/api/participants").expect(401);
		await request(app).post("/api/participants/me").send({}).expect(401);
		await request(app).delete("/api/participants/me").send({}).expect(401);
		for (const path of ["/api/participants/me/question/", "/API/PARTICIPANTS/ME/QUESTION", "/api/participants/me/Question"]) {
			await request(app).get(path).expect(401);
		}
		for (const path of ["/api/participants/me/response/", "/API/PARTICIPANTS/ME/RESPONSE", "/api/participants/me/Response"]) {
			await request(app).put(path).send({}).expect(401);
		}
		await request(app).put("/api/participants/me/question").send({}).expect(401);
		await request(app).post("/api/participants/me/response").send({}).expect(401);
		await request(app).get("/api/participants/me/response").expect(401);
		// F13: the same for previewing an answer.
		for (const path of ["/api/participants/me/preview/", "/API/PARTICIPANTS/ME/PREVIEW", "/api/participants/me/Preview"]) {
			await request(app).post(path).send({}).expect(401);
		}
		await request(app).get("/api/participants/me/preview").expect(401);
		await request(app).put("/api/participants/me/preview").send({}).expect(401);
		await request(app).post("/api/participants/preview").send({}).expect(401);
	});

	it("matches the Q&A participant routes exactly too, so other spellings and methods need a session (F18)", async () => {
		for (const path of ["/api/participants/me/qa/", "/API/PARTICIPANTS/ME/QA", "/api/participants/me/Qa", "/api/participants/me/QA"]) {
			await request(app).post(path).send({ text: "Why?" }).expect(401);
			await request(app).get(path).expect(401);
			await request(app).delete(path).send({ id: "00000000-0000-4000-8000-000000000000" }).expect(401);
		}
		await request(app).put("/api/participants/me/qa").send({}).expect(401);
		await request(app).patch("/api/participants/me/qa").send({}).expect(401);
		await request(app).get("/api/participants/me/qa/00000000-0000-4000-8000-000000000000").expect(401);
		await request(app).delete("/api/participants/me/qa/00000000-0000-4000-8000-000000000000").send({}).expect(401);
		await request(app).post("/api/participants/qa").send({}).expect(401);
	});

	it("lets the Q&A participant routes through the guard without a session, to refuse a bad token themselves (F18)", async () => {
		const sends: [string, (req: request.Test) => request.Test][] = [
			["POST", (req) => req.send({ text: "Why?" })],
			["GET", (req) => req],
			["DELETE", (req) => req.send({ id: "00000000-0000-4000-8000-000000000000" })],
		];
		for (const [method, send] of sends) {
			const call = request(app)[method.toLowerCase() as "post" | "get" | "delete"]("/api/participants/me/qa");
			const res = await send(call.set("Cookie", "engageed_participant=garbage"));
			expect(res.status, method).toBe(401);
			expect(res.body.error, method).not.toBe("Not signed in.");
			expect(String(res.headers["set-cookie"] ?? "").includes("engageed_participant=;"), method).toBe(true);
		}
	});

	it("matches the installed plugins' list exactly too, so other spellings and methods need a session", async () => {
		for (const path of ["/api/plugins/", "/API/PLUGINS", "/api/Plugins", "/api/plugins/x", "/api/plugins/x/1.0.0"]) {
			await request(app).get(path).expect(401);
		}
		for (const method of ["post", "put", "patch", "delete"] as const) {
			await request(app)[method]("/api/plugins").send({}).expect(401);
		}
	});

	it("matches the presenter routes exactly too, and lets them through the guard without a session", async () => {
		for (const path of ["/api/presenters/", "/API/PRESENTERS", "/api/Presenters", "/api/presenters/me"]) {
			await request(app).post(path).send({}).expect(401);
		}
		for (const path of ["/api/presenters/me/screen/", "/API/PRESENTERS/ME/SCREEN", "/api/presenters/me/Screen", "/api/presenters/me"]) {
			await request(app).get(path).expect(401);
		}
		await request(app).get("/api/presenters").expect(401);
		await request(app).delete("/api/presenters/me/screen").send({}).expect(401);
		// The router answers: a body that fails the contract is its 400, and a cookie that is not a token its own 401.
		const pair = await request(app).post("/api/presenters").send({});
		expect(pair.status, pair.text).toBe(400);
		expect(pair.body.error).not.toBe("Not signed in.");
		const screen = await request(app).get("/api/presenters/me/screen").set("Cookie", "engageed_presenter=garbage");
		expect(screen.status, screen.text).toBe(401);
		expect(screen.body.error).not.toBe("Not signed in.");
	});

	it("lets the participant routes through the guard without a session", async () => {
		// The router answers: a body that fails the contract is its 400, not the guard's 401.
		const join = await request(app).post("/api/participants").send({});
		expect(join.status, join.text).toBe(400);
		expect(join.body.error).not.toBe("Not signed in.");
		// A cookie that is not a token is refused, and cleared, by the router.
		const me = await request(app).get("/api/participants/me").set("Cookie", "engageed_participant=garbage");
		expect(me.status).toBe(401);
		expect(String(me.headers["set-cookie"] ?? "")).toMatch(/engageed_participant=;/);
		// F8: the same for reading the open question and answering it.
		const question = await request(app).get("/api/participants/me/question").set("Cookie", "engageed_participant=garbage");
		expect(question.status).toBe(401);
		expect(question.body.error).not.toBe("Not signed in.");
		expect(String(question.headers["set-cookie"] ?? "")).toMatch(/engageed_participant=;/);
		const answer = await request(app)
			.put("/api/participants/me/response")
			.set("Cookie", "engageed_participant=garbage")
			.send({ questionId: "00000000-0000-4000-8000-000000000000", answer: { type: "io.github.m-messer.engageed.mcq", optionIds: ["00000000-0000-4000-8000-000000000001"] } });
		expect(answer.status).toBe(401);
		expect(answer.body.error).not.toBe("Not signed in.");
		expect(String(answer.headers["set-cookie"] ?? "")).toMatch(/engageed_participant=;/);
		// F13: and for previewing an answer.
		const preview = await request(app)
			.post("/api/participants/me/preview")
			.set("Cookie", "engageed_participant=garbage")
			.send({ questionId: "00000000-0000-4000-8000-000000000000", latex: "x" });
		expect(preview.status).toBe(401);
		expect(preview.body.error).not.toBe("Not signed in.");
		expect(String(preview.headers["set-cookie"] ?? "")).toMatch(/engageed_participant=;/);
	});

	it("refuses to mount a router outside /api", () => {
		expect(() =>
			createApp({
				health: async () => ({ healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } }),
				auth: unusedAuth,
				cookie: TEST_COOKIE,
				routers: [{ path: "/things" as `/api/${string}`, router: Router() }],
			}),
		).toThrow(/not under \/api/);
	});
});

describe("a router added later under /api", () => {
	async function signedInApp() {
		const { app: withThings, oidc } = createTestApp({ routers: [{ path: "/api/things", router: thingsRouter() }] });
		const { id, cookie } = await signIn(withThings, oidc);
		return { app: withThings, cookie, userId: id };
	}

	it("inherits the JSON Content-Type check on state-changing methods", async () => {
		const { app: withThings, cookie } = await signedInApp();

		for (const send of [
			(req: request.Test) => req.type("form").send({ a: "1" }),
			(req: request.Test) => req.set("Content-Type", "text/plain").send("{}"),
			(req: request.Test) => req,
		]) {
			const res = await send(request(withThings).post("/api/things/1/archive").set("Cookie", cookie));
			expect(res.status).toBe(415);
			expect(res.body).toEqual({ error: "Requests must be sent as application/json." });
		}
		await request(withThings).post("/api/things/1/archive").set("Cookie", cookie).send({}).expect(200);
	});

	it("leaves GET alone and checks other state-changing methods too", async () => {
		const { app: withThings, cookie } = await signedInApp();

		await request(withThings).get("/api/things").set("Cookie", cookie).expect(200);
		for (const method of ["put", "patch", "delete"] as const) {
			await request(withThings)[method]("/api/things/1").set("Cookie", cookie).expect(415);
		}
	});

	it("checks the Content-Type even on a path no route matches", async () => {
		const { app: withThings, cookie } = await signedInApp();

		await request(withThings).post("/api/x").set("Cookie", cookie).type("form").send({ a: "1" }).expect(415);
	});

	it("answers a signed-out caller 401 before looking at the Content-Type or the body", async () => {
		const { app: withThings } = await signedInApp();

		for (const send of [
			(req: request.Test) => req.type("form").send({ a: "1" }),
			(req: request.Test) => req.set("Content-Type", "text/plain").send("{}"),
			(req: request.Test) => req.set("Content-Type", "application/json").send('{"title":'),
			(req: request.Test) => req,
		]) {
			for (const path of ["/api/things/1/archive", "/api/x"]) {
				const res = await send(request(withThings).post(path));
				expect(res.status, path).toBe(401);
				expect(res.body).toEqual({ error: "Not signed in." });
			}
		}
	});

	it("still answers the public routes 415 and 400 without a session", async () => {
		const { app: withThings } = await signedInApp();

		await request(withThings).post("/api/auth/logout").type("form").send({ a: "b" }).expect(415);
		const malformed = await request(withThings)
			.post("/api/auth/logout")
			.set("Content-Type", "application/json")
			.send('{"a":')
			.expect(400);
		expect(malformed.body).toEqual({ error: "Malformed JSON body" });
	});

	it("answers a signed-in caller 400 for malformed JSON on a private route", async () => {
		const { app: withThings, cookie } = await signedInApp();

		await request(withThings)
			.post("/api/things/1/archive")
			.set("Cookie", cookie)
			.set("Content-Type", "application/json")
			.send('{"a":')
			.expect(400);
	});

	it("inherits the sign-in, with req.instructor set", async () => {
		const { app: withThings, cookie, userId } = await signedInApp();

		await request(withThings).get("/api/things").expect(401);
		const res = await request(withThings).get("/api/things").set("Cookie", cookie).expect(200);
		expect(res.body).toEqual({ ownerId: userId });
	});
});
