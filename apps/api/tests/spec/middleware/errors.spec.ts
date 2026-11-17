import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { inspect } from "node:util";
import { ApiError, describeErrorForLog, errorHandler, notFound, OUTAGE_LOG_INTERVAL_MS } from "../../../src/middleware/errors";
import { DependencyUnavailableError } from "../../../src/services/errors";

/** An app whose only route fails with `error`, behind the two handlers. */
function failingWith(error: unknown, log = vi.fn()) {
	const app = express();
	app.use(express.json({ limit: "10b" }));
	app.post("/fail", () => {
		throw error;
	});
	app.get("/fail", () => {
		throw error;
	});
	app.get("/async", async () => {
		await Promise.resolve();
		throw error;
	});
	app.get("/late", (_req, res, next) => {
		res.status(200).write("partial");
		next(error);
	});
	app.use(notFound);
	app.use(errorHandler({ log }));
	return { app, log };
}

describe("notFound", () => {
	it("answers with JSON 404", async () => {
		const res = await request(failingWith(new Error("x")).app).get("/missing");

		expect(res.status).toBe(404);
		expect(res.body).toEqual({ error: "Not found" });
	});
});

describe("errorHandler", () => {
	it("turns a thrown error into a generic 500 and logs it", async () => {
		const error = new Error("secret detail");
		const { app, log } = failingWith(error);

		const res = await request(app).get("/fail");

		expect(res.status).toBe(500);
		expect(res.body).toEqual({ error: "Internal server error" });
		expect(res.text).not.toContain("secret detail");
		expect(log).toHaveBeenCalledWith(expect.stringMatching(/^Request failed: Error: secret detail\n\s+at /));
	});

	it("catches a rejected async handler", async () => {
		const res = await request(failingWith(new Error("async")).app).get("/async");

		expect(res.status).toBe(500);
		expect(res.body).toEqual({ error: "Internal server error" });
	});

	it("treats a thrown non-Error value as a 500", async () => {
		const res = await request(failingWith("just a string").app).get("/fail");

		expect(res.status).toBe(500);
		expect(res.body).toEqual({ error: "Internal server error" });
	});

	it("does not trust a status on an error that is not marked as exposed", async () => {
		const error = Object.assign(new Error("db said no"), { status: 400 });

		const res = await request(failingWith(error).app).get("/fail");

		expect(res.status).toBe(500);
	});

	it("keeps the status of an exposed client error with a fixed message", async () => {
		const error = Object.assign(new Error("internal wording"), { status: 403, expose: true });
		const { app, log } = failingWith(error);

		const res = await request(app).get("/fail");

		expect(res.status).toBe(403);
		expect(res.body).toEqual({ error: "Forbidden" });
		expect(log).not.toHaveBeenCalled();
	});

	it("answers malformed JSON with 400 without logging", async () => {
		const { app, log } = failingWith(new Error("unused"));

		const res = await request(app).post("/fail").set("Content-Type", "application/json").send("{");

		expect(res.status).toBe(400);
		expect(res.body).toEqual({ error: "Malformed JSON body" });
		expect(log).not.toHaveBeenCalled();
	});

	it("answers an oversized body with 413", async () => {
		const res = await request(failingWith(new Error("unused")).app)
			.post("/fail")
			.send({ title: "far more than ten bytes" });

		expect(res.status).toBe(413);
		expect(res.body).toEqual({ error: "Request body too large" });
	});

	it("leaves a response that has already started to Express", async () => {
		const { app, log } = failingWith(new Error("late"));

		await request(app)
			.get("/late")
			.catch(() => undefined);

		expect(log).not.toHaveBeenCalled();
	});
});

describe("errorHandler with expected failures", () => {
	it("sends an ApiError's status, message and headers as they are", async () => {
		const { app, log } = failingWith(new ApiError(429, "Too many attempts.", { "Retry-After": "30" }));

		const res = await request(app).get("/async");

		expect(res.status).toBe(429);
		expect(res.body).toEqual({ error: "Too many attempts." });
		expect(res.headers["retry-after"]).toBe("30");
		expect(log).not.toHaveBeenCalled();
	});

	it("turns an unavailable dependency into a generic 503 and logs the cause", async () => {
		const cause = new Error("connect ECONNREFUSED 10.0.0.7:6379");
		const { app, log } = failingWith(new DependencyUnavailableError("valkey", cause));

		const res = await request(app).get("/fail");

		expect(res.status).toBe(503);
		expect(res.body).toEqual({ error: "Service temporarily unavailable. Try again shortly." });
		expect(res.text).not.toContain("10.0.0.7");
		expect(log).toHaveBeenCalledTimes(1);
		expect(log).toHaveBeenCalledWith(
			"valkey unavailable, answering 503 (logged at most once a minute): Error: connect ECONNREFUSED 10.0.0.7:6379",
		);
	});
});

describe("log scrubbing", () => {
	const HASH = "$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNo";
	const EMAIL = "ada@example.org";

	/** Shaped like drizzle-orm's DrizzleQueryError wrapping a pg DatabaseError. */
	function drizzleError() {
		const pgError = Object.assign(new Error('new row for relation "users" violates check constraint "users_display_name_length"'), {
			name: "error",
			code: "23514",
			constraint: "users_display_name_length",
			table: "users",
			detail: `Failing row contains (1, ${EMAIL}, ${HASH}, Ada, now, now).`,
			where: `SQL statement with ${EMAIL}`,
		});
		return Object.assign(
			new Error(`Failed query: insert into "users" ("email", "password_hash") values ($1, $2)\nparams: ${EMAIL},${HASH}`),
			{
				name: "DrizzleQueryError",
				query: 'insert into "users" ("email", "password_hash") values ($1, $2)',
				params: [EMAIL, HASH],
				cause: pgError,
			},
		);
	}

	it("never prints a query, its parameters or Postgres's detail", () => {
		const text = describeErrorForLog(drizzleError());

		expect(text).not.toContain(HASH);
		expect(text).not.toContain("argon2");
		expect(text).not.toContain(EMAIL);
		expect(text).not.toContain("insert into");
		expect(text).toContain("DrizzleQueryError: Failed query (query and parameters withheld)");
		expect(text).toContain(
			'Caused by: error: new row for relation "users" violates check constraint "users_display_name_length" [code=23514, constraint=users_display_name_length, table=users]',
		);
	});

	it("scrubs a Drizzle error however deeply it is nested in causes", () => {
		const outer = new Error("users: insert failed", { cause: new Error("wrapper", { cause: drizzleError() }) });

		const text = describeErrorForLog(outer);

		expect(text).not.toContain(HASH);
		expect(text).not.toContain(EMAIL);
		expect(text.match(/Caused by:/g)).toHaveLength(3);
	});

	it("survives a cause cycle and non-Error values", () => {
		const a = new Error("a") as Error & { cause?: unknown };
		a.cause = a;

		expect(describeErrorForLog(a).split("\n")[0]).toBe("Error: a");
		expect(describeErrorForLog("just a string")).toBe("just a string");
		expect(describeErrorForLog(undefined)).toBe("");
	});

	it("is what the handler logs for a 500, from a route that threw a Drizzle error", async () => {
		const { app, log } = failingWith(drizzleError());

		await request(app).get("/fail").expect(500);

		expect(log).toHaveBeenCalledTimes(1);
		const logged = inspect(log.mock.calls[0]);
		expect(logged).not.toContain(HASH);
		expect(logged).not.toContain(EMAIL);
		expect(logged).toContain("users_display_name_length");
	});

	it("does not print the hash in a 503's log line either", async () => {
		const { app, log } = failingWith(new DependencyUnavailableError("postgres", drizzleError()));

		await request(app).get("/fail").expect(503);

		expect(inspect(log.mock.calls)).not.toContain(HASH);
		expect(inspect(log.mock.calls)).not.toContain(EMAIL);
	});
});

describe("outage logging", () => {
	function appAt(clock: { now: number }) {
		const log = vi.fn();
		const app = express();
		let dependency = "valkey";
		app.get("/fail", () => {
			throw new DependencyUnavailableError(dependency, new Error(`connect ECONNREFUSED ${dependency}`));
		});
		app.use(errorHandler({ log, now: () => clock.now }));
		return { app, log, use: (name: string) => (dependency = name) };
	}

	it("logs one line per dependency, at most once a minute, without a stack", async () => {
		const clock = { now: 0 };
		const { app, log, use } = appAt(clock);

		for (let i = 0; i < 5; i++) {
			await request(app).get("/fail").expect(503);
		}
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0][0]).not.toContain("\n");
		expect(log.mock.calls[0][0]).toMatch(/^valkey unavailable/);

		use("postgres");
		await request(app).get("/fail").expect(503);
		expect(log).toHaveBeenCalledTimes(2);
		expect(log.mock.calls[1][0]).toMatch(/^postgres unavailable/);

		use("valkey");
		clock.now = OUTAGE_LOG_INTERVAL_MS - 1;
		await request(app).get("/fail").expect(503);
		expect(log).toHaveBeenCalledTimes(2);

		clock.now = OUTAGE_LOG_INTERVAL_MS;
		await request(app).get("/fail").expect(503);
		expect(log).toHaveBeenCalledTimes(3);
	});
});
