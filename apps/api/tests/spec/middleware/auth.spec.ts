import { describe, expect, it } from "vitest";
import express, { type Request } from "express";
import request from "supertest";
import {
	createRequireInstructor,
	instructorHandler,
	readCookie,
	requireJsonContentType,
	signedInInstructor,
} from "../../../src/middleware/auth";
import { errorHandler } from "../../../src/middleware/errors";
import { createTestApp, TEST_COOKIE } from "../../support/auth";

const withCookie = (cookie: string | undefined) => ({ headers: { cookie } }) as unknown as Request;

describe("readCookie", () => {
	it("finds the named cookie among others", () => {
		expect(readCookie(withCookie("a=1; engageed_session=abc; b=2"), "engageed_session")).toBe("abc");
	});

	it("does not match a cookie whose name only ends with the one asked for", () => {
		expect(readCookie(withCookie("xengageed_session=abc"), "engageed_session")).toBeUndefined();
	});

	it("returns undefined without a Cookie header", () => {
		expect(readCookie(withCookie(undefined), "engageed_session")).toBeUndefined();
	});
});

describe("signedInInstructor", () => {
	it("throws when requireInstructor did not run", () => {
		expect(() => signedInInstructor({} as Request)).toThrow(/requireInstructor/);
	});
});

/**
 * A route of a later feature, mounted the way F4 onwards will mount theirs,
 * sharing the auth service (and so the stores) of a test app.
 */
async function ownedRouteApp() {
	const { app: authApp, auth } = createTestApp();
	const credentials = { email: "ada@example.org", password: "Correct-h0rse" };
	await request(authApp)
		.post("/api/auth/register")
		.send({ ...credentials, displayName: "Ada" })
		.expect(201);
	const login = await request(authApp).post("/api/auth/login").send(credentials).expect(200);
	const cookie = (login.headers["set-cookie"] as unknown as string[])[0].split(";")[0];

	const app = express();
	const requireInstructor = createRequireInstructor(auth, TEST_COOKIE);
	app.get(
		"/api/things",
		requireInstructor,
		instructorHandler((req, res) => {
			res.json({ instructor: req.instructor });
		}),
	);
	// A route that forgot the middleware.
	app.get(
		"/api/forgot",
		instructorHandler((req, res) => {
			res.json({ instructor: req.instructor });
		}),
	);
	app.use(errorHandler({ log: () => undefined }));
	return { app, cookie, userId: login.body.user.id as string };
}

describe("requireInstructor and instructorHandler", () => {
	it("attach the signed-in instructor's id, email and display name to the request", async () => {
		const { app, cookie, userId } = await ownedRouteApp();

		const res = await request(app).get("/api/things").set("Cookie", cookie);

		expect(res.status).toBe(200);
		expect(res.body).toEqual({ instructor: { id: userId, email: "ada@example.org", displayName: "Ada" } });
	});

	it("answer 401 JSON without a session, before the handler runs", async () => {
		const { app } = await ownedRouteApp();

		const res = await request(app).get("/api/things");

		expect(res.status).toBe(401);
		expect(res.body).toEqual({ error: "Not signed in." });
	});

	it("fail with 500, not an unowned request, when the middleware is missing", async () => {
		const { app, cookie } = await ownedRouteApp();

		const res = await request(app).get("/api/forgot").set("Cookie", cookie);

		expect(res.status).toBe(500);
		expect(res.body).toEqual({ error: "Internal server error" });
	});
});

describe("requireJsonContentType", () => {
	const app = express();
	app.post("/", requireJsonContentType, (_req, res) => {
		res.status(204).end();
	});
	app.use(errorHandler({ log: () => undefined }));

	it.each(["application/json", "application/json; charset=utf-8", "Application/JSON"])("accepts %s", async (type) => {
		await request(app).post("/").set("Content-Type", type).expect(204);
	});

	it.each(["application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "text/plain", "application/vnd.api+json"])(
		"refuses %s with 415",
		async (type) => {
			const res = await request(app).post("/").set("Content-Type", type).send("x");

			expect(res.status).toBe(415);
			expect(res.body).toEqual({ error: "Requests must be sent as application/json." });
		},
	);

	it("refuses a post without a Content-Type", async () => {
		await request(app).post("/").expect(415);
	});
});
