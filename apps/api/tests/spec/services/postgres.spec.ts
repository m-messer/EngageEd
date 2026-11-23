import { afterAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createPostgres, isPostgresUnavailable, POOL_CONFIG } from "../../../src/services/postgres";
import { createHealthCheck } from "../../../src/services/health";
import {
	closedPort,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
	silentServer,
} from "../../support/services";

// The live case pings the database itself and changes nothing, but it uses
// the same URL guard as the migration test for consistency.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe("application pool settings", () => {
	it("bounds connection waits and stuck queries without cutting off normal work", () => {
		expect(POOL_CONFIG).toEqual({
			connectionTimeoutMillis: 5000,
			keepAlive: true,
			statement_timeout: 30_000,
			query_timeout: 35_000,
		});
		expect(POOL_CONFIG.query_timeout).toBeGreaterThan(POOL_CONFIG.statement_timeout);
	});
});

describe("isPostgresUnavailable", () => {
	const coded = (code: string, message = "x") => Object.assign(new Error(message), { code });
	/** As drizzle-orm wraps a driver error. */
	const wrapped = (cause: unknown) =>
		Object.assign(new Error("Failed query: select 1\nparams: "), { query: "select 1", params: [], cause });

	it.each([
		["a refused connection", coded("ECONNREFUSED")],
		["an unknown host", coded("ENOTFOUND")],
		["a DNS failure", coded("EAI_AGAIN")],
		["a connect timeout", coded("ETIMEDOUT")],
		["a reset connection", coded("ECONNRESET")],
		["the pool's connection timeout", new Error("timeout exceeded when trying to connect")],
		["a client connection timeout", new Error("Connection terminated due to connection timeout")],
		["a lost connection", new Error("Connection terminated unexpectedly")],
		["query_timeout", new Error("Query read timeout")],
		["SQLSTATE 08006", coded("08006", "connection failure")],
		["SQLSTATE 08001", coded("08001")],
		["admin shutdown (57P01)", coded("57P01", "terminating connection due to administrator command")],
		["crash shutdown (57P02)", coded("57P02")],
		["cannot connect now (57P03)", coded("57P03", "the database system is starting up")],
		["a happy-eyeballs AggregateError", Object.assign(new AggregateError([coded("ECONNREFUSED"), coded("ECONNREFUSED")]), { code: undefined })],
	])("is true for %s, also inside Drizzle's wrapper", (_case, error) => {
		expect(isPostgresUnavailable(error)).toBe(true);
		expect(isPostgresUnavailable(wrapped(error))).toBe(true);
	});

	it.each([
		["a unique violation", coded("23505")],
		["a check violation", coded("23514")],
		["a syntax error", coded("42601")],
		["statement_timeout (57014, query cancelled)", coded("57014")],
		["a plain error", new Error("boom")],
		["a non-error", "ECONNREFUSED"],
	])("is false for %s", (_case, error) => {
		expect(isPostgresUnavailable(error)).toBe(false);
		expect(isPostgresUnavailable(wrapped(error))).toBe(false);
	});
});

describe("createPostgres().ping when Postgres is down", () => {
	it("rejects quickly when nothing listens on the port", async () => {
		const postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
		try {
			const started = Date.now();
			await expect(postgres.ping()).rejects.toThrow();
			expect(Date.now() - started).toBeLessThan(1500);
		} finally {
			await postgres.close();
		}
	});

	it("rejects within its timeout when the server accepts and never answers", async () => {
		const silent = await silentServer();
		const postgres = createPostgres(`postgres://u:p@127.0.0.1:${silent.port}/db`, {
			pingTimeoutMs: 200,
		});
		try {
			const started = Date.now();
			await expect(postgres.ping()).rejects.toThrow();
			expect(Date.now() - started).toBeLessThan(1000);
			// Repeated pings against the hung server do not queue up behind each other.
			const pings = await Promise.allSettled([postgres.ping(), postgres.ping(), postgres.ping()]);
			expect(pings.map((ping) => ping.status)).toEqual(["rejected", "rejected", "rejected"]);
			expect(Date.now() - started).toBeLessThan(2000);
		} finally {
			await postgres.close();
			await silent.close();
		}
	});

	it("makes /health report postgres unavailable within the timeout", async () => {
		const postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
		try {
			const check = createHealthCheck(
				{ postgres: () => postgres.ping(), redis: async () => undefined },
				{ timeoutMs: 1000, onChange: () => undefined },
			);

			const report = await check();

			expect(report.body.checks).toEqual({ postgres: "unavailable", redis: "ok" });
		} finally {
			await postgres.close();
		}
	});
});

describe.runIf(servicesRequired && !reachable)("createPostgres().ping (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but no Postgres answered at the configured URL");
	});
});

describe.skipIf(!reachable)("createPostgres().ping against a live Postgres", () => {
	const postgres = createPostgres(resolved.url ?? "");

	afterAll(async () => {
		await postgres.close();
	});

	it("resolves", async () => {
		await expect(postgres.ping()).resolves.toBeUndefined();
	});

	it("serves queries through the application pool", async () => {
		// A probe of the server's own database, which has none of our tables to select from.
		const result = await postgres.db.execute(sql`select 1 as one`);
		expect(result.rows).toEqual([{ one: 1 }]);
	});
});
