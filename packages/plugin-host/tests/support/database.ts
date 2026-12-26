import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { plugins, pluginVersions, schema } from "@engageed/db";
import { rowOf, type TestArchive } from "./plugins.js";
import { createMigratedTestDatabase } from "../../../../apps/api/tests/support/services.js";

/*
 * F15, slice registry: a throwaway database with every migration applied,
 * and plugins written to it as an install writes them.
 */

export type Database = NodePgDatabase<typeof schema>;

export type TestDatabase = { db: Database; close: () => Promise<void> };

export async function openTestDatabase(serverUrl: string): Promise<TestDatabase> {
	const { url, drop } = await createMigratedTestDatabase(serverUrl);
	const pool = new Pool({ connectionString: url });
	return {
		db: drizzle(pool, { schema }),
		close: async () => {
			await pool.end();
			await drop();
		},
	};
}

/** Writes a plugin with the archives' versions, the last of them active. */
export async function writePlugin(
	db: Database,
	archives: readonly TestArchive[],
	{ enabled = true, createdAt }: { enabled?: boolean; createdAt?: Date } = {},
): Promise<void> {
	const rows = archives.map(rowOf);
	const active = rows[rows.length - 1];
	await db.transaction(async (transaction) => {
		await transaction.insert(plugins).values({ id: active.id, activeVersion: active.version, enabled, createdAt });
		await transaction
			.insert(pluginVersions)
			.values(rows.map(({ id, version, signedTextSha256, bytes }) => ({ pluginId: id, version, signedTextSha256, archive: bytes })));
	});
}
