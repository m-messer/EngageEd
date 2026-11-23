import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client } from "pg";
import { MIGRATIONS_FOLDER } from "@engageed/db";

// Arbitrary but fixed: every EngageEd migrator must ask for the same lock.
const MIGRATION_LOCK_ID = 4_536_101;

/**
 * Applies every pending migration in `migrationsFolder`, by default the one
 * `@engageed/db` generates beside its schema. A session-level advisory lock
 * makes concurrent callers queue: the first applies the migrations, the
 * others wait, then find nothing left to do.
 */
export async function runMigrations(
	databaseUrl: string,
	migrationsFolder: string = MIGRATIONS_FOLDER,
): Promise<void> {
	const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 5000 });
	await client.connect();
	try {
		await client.query("select pg_advisory_lock($1)", [MIGRATION_LOCK_ID]);
		// The lock goes with the session, so closing the client releases it
		// even if a migration fails.
		await migrate(drizzle(client), { migrationsFolder });
	} finally {
		await client.end();
	}
}
