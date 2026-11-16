import { afterAll, describe, expect, it } from "vitest";
import { createPostgres, POOL_CONFIG } from "../../../src/services/postgres";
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
		const result = await postgres.db.execute("select 1 as one");
		expect(result.rows).toEqual([{ one: 1 }]);
	});
});
