import { type AddressInfo, createServer, type Socket } from "node:net";
import { describe, expect, it } from "vitest";
import { createWorkerPool, WORKER_POOL_LIMITS } from "../../src/postgres";

// F15 (ADR-016): the worker reads the installed plugins before it takes jobs,
// so a Postgres that stops answering must fail a query, not hold it for ever.

describe("createWorkerPool", () => {
	it("keeps to the configured size and the limits", async () => {
		const pool = createWorkerPool({ databaseUrl: "postgres://127.0.0.1:1/engageed", databasePoolMax: 3 });

		expect(pool.options).toMatchObject({ max: 3, ...WORKER_POOL_LIMITS });
		// The server's own limit comes first, so its connection survives.
		expect(WORKER_POOL_LIMITS.statement_timeout).toBeLessThan(WORKER_POOL_LIMITS.query_timeout);

		await pool.end();
	});

	it("gives up on a server that takes the connection and says nothing", async () => {
		const sockets: Socket[] = [];
		const server = createServer((socket) => sockets.push(socket));
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		const pool = createWorkerPool({ databaseUrl: `postgres://127.0.0.1:${port}/engageed`, databasePoolMax: 1 }, { connectionTimeoutMillis: 100 });
		try {
			await expect(pool.connect()).rejects.toThrow("timeout");
		} finally {
			sockets.forEach((socket) => socket.destroy());
			await pool.end();
			server.close();
		}
	});
});
