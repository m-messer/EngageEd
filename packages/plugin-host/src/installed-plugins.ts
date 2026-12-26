import type { schema } from "@engageed/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

/** An enabled plugin's active version, as far as it tells whether anything changed. */
export interface ActiveVersion {
	id: string;
	version: string;
	/** Equal for the same files, however their archive was compressed. */
	signedTextSha256: string;
}

/** Where a plugin host reads the installed plugins. */
export interface InstalledPluginSource {
	/**
	 * The enabled plugins' active versions, the one installed first at the
	 * front and those installed in the same instant by their id, so every
	 * process has one order. Archives are left out, since this is read often.
	 */
	list(): Promise<ActiveVersion[]>;
	/** A version's archive, or undefined when it is no longer stored. */
	archive(version: ActiveVersion): Promise<Uint8Array | undefined>;
}

/** Reads the installed plugins from Postgres. */
export function createInstalledPluginSource(_db: NodePgDatabase<typeof schema>): InstalledPluginSource {
	throw new Error("Reading the installed plugins is not implemented yet.");
}
