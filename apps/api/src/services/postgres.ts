import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "../db/schema";

export type Postgres = ReturnType<typeof createPostgres>;

/** Opens nothing until the first query; call `close` on shutdown. */
export function createPostgres(databaseUrl: string) {
	const pool = new Pool({
		connectionString: databaseUrl,
		connectionTimeoutMillis: 2000,
	});
	// An idle client whose server went away emits here; without a listener
	// the process would crash instead of reconnecting on the next query.
	pool.on("error", (error) => {
		console.error("postgres: idle client error:", error.message);
	});

	return {
		db: drizzle(pool, { schema }),
		async ping(): Promise<void> {
			await pool.query("select 1");
		},
		async close(): Promise<void> {
			await pool.end();
		},
	};
}
