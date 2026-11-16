import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolConfig } from "pg";
import * as schema from "../db/schema";

export type Postgres = ReturnType<typeof createPostgres>;

export type PostgresOptions = {
	/**
	 * How long the health ping may take, from asking for a connection to the
	 * answer. Past it the ping fails and its connection is thrown away.
	 */
	pingTimeoutMs?: number;
};

export const DEFAULT_PING_TIMEOUT_MS = 1500;

/**
 * Settings for the application pool. They only catch connections and
 * queries that are clearly stuck, so they will not cut off real work:
 * - connectionTimeoutMillis: a request waits at most this long for a
 *   connection, whether the pool is full or the server does not answer.
 * - keepAlive: TCP keep-alive notices a peer that vanished without closing.
 * - statement_timeout: the server cancels any statement running longer.
 * - query_timeout: the client gives up on a server that stopped answering
 *   (statement_timeout needs a live server); a little longer, so the
 *   server-side cancel normally wins and the connection survives.
 */
export const POOL_CONFIG = {
	connectionTimeoutMillis: 5000,
	keepAlive: true,
	statement_timeout: 30_000,
	query_timeout: 35_000,
} satisfies PoolConfig;

function onIdleError(error: Error): void {
	// An idle client whose server went away emits here; without a listener
	// the process would crash instead of reconnecting on the next query.
	console.error("postgres: idle client error:", error.message);
}

/** Opens nothing until the first query; call `close` on shutdown. */
export function createPostgres(
	databaseUrl: string,
	{ pingTimeoutMs = DEFAULT_PING_TIMEOUT_MS }: PostgresOptions = {},
) {
	const pool = new Pool({ connectionString: databaseUrl, ...POOL_CONFIG });
	pool.on("error", onIdleError);

	// The ping has its own single-connection pool with strict timeouts, so a
	// Postgres that accepts connections and then stops answering costs the
	// health check at most one connection and never starves the application
	// pool. A ping that times out is abandoned on both sides: query_timeout
	// rejects it and pg-pool destroys the client it was released with, and
	// statement_timeout cancels it on the server if the server is still there.
	const pingPool = new Pool({
		connectionString: databaseUrl,
		max: 1,
		keepAlive: true,
		connectionTimeoutMillis: pingTimeoutMs,
		query_timeout: pingTimeoutMs,
		statement_timeout: pingTimeoutMs,
	});
	pingPool.on("error", onIdleError);

	return {
		db: drizzle(pool, { schema }),
		async ping(): Promise<void> {
			await pingPool.query("select 1");
		},
		async close(): Promise<void> {
			await Promise.all([pool.end(), pingPool.end()]);
		},
	};
}
