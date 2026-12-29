import { Pool, type PoolConfig } from "pg";
import type { Config } from "./config";

/**
 * Time limits that only catch a Postgres that is stuck, the same as the
 * API's. Without them, one that stops answering would hold the first read of
 * the installed plugins, and so the start of the worker, for ever (ADR-016).
 * The worker's queries read or write one question's answers in one session
 * through an index, or one plugin's archive of a few megabytes, so they take
 * milliseconds, and jobs hold no connection while a checker runs, so even a
 * pool of one is not waited on for long.
 *
 * The client's limit is a little longer than the server's, so that a server
 * that still answers cancels the query itself and the connection survives.
 */
export const WORKER_POOL_LIMITS = {
	connectionTimeoutMillis: 5000,
	keepAlive: true,
	statement_timeout: 30_000,
	query_timeout: 35_000,
} satisfies PoolConfig;

/** The worker's one pool. It opens nothing until the first query. */
export function createWorkerPool(
	{ databaseUrl, databasePoolMax }: Pick<Config, "databaseUrl" | "databasePoolMax">,
	limits: PoolConfig = {},
): Pool {
	const pool = new Pool({ connectionString: databaseUrl, max: databasePoolMax, ...WORKER_POOL_LIMITS, ...limits });
	// An idle client's error would otherwise crash the process; the message names no query or value.
	pool.on("error", (error) => console.error("postgres: idle client error:", error.message));
	return pool;
}
