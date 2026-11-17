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

/** Socket and DNS errors that mean the server could not be reached. */
const UNREACHABLE_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ENOTFOUND",
	"EAI_AGAIN",
	"ETIMEDOUT",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EPIPE",
]);

/** Errors pg and pg-pool raise themselves, without a code, when the server is unreachable or stuck. */
const UNREACHABLE_MESSAGES = [
	"timeout exceeded when trying to connect", // pg-pool: connectionTimeoutMillis
	"Connection terminated due to connection timeout",
	"Connection terminated unexpectedly",
	"Query read timeout", // query_timeout
];

/**
 * Whether a query failed because Postgres is unavailable, as opposed to a
 * problem with the query: a refused or timed-out connection, a lost
 * connection, SQLSTATE class 08 (connection exception), or 57P01-57P03
 * (the server is shutting down, crashed or still starting). Looks through
 * Drizzle's wrapper and any `cause` chain.
 */
export function isPostgresUnavailable(error: unknown): boolean {
	for (let current = error, depth = 0; typeof current === "object" && current !== null && depth < 5; depth++) {
		const { code, message } = current as { code?: unknown; message?: unknown };
		if (typeof code === "string" && (UNREACHABLE_CODES.has(code) || code.startsWith("08") || /^57P0[1-3]$/.test(code))) {
			return true;
		}
		if (typeof message === "string" && UNREACHABLE_MESSAGES.some((known) => message.startsWith(known))) {
			return true;
		}
		// Node's happy-eyeballs connect fails with an AggregateError of one error per address.
		const errors = (current as { errors?: unknown }).errors;
		if (Array.isArray(errors) && errors.some((inner) => isPostgresUnavailable(inner))) {
			return true;
		}
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}
