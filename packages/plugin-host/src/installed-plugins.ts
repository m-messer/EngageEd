import { plugins, pluginVersions, type schema } from "@engageed/db";
import { and, asc, eq } from "drizzle-orm";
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
	/**
	 * The settings each enabled plugin's checker was given with the plugins
	 * command, by its id (ADR-016). A value may be a secret, so none is ever
	 * logged. Only someone writing to the table could make one other than text.
	 */
	checkerSettings(): Promise<Record<string, Readonly<Record<string, unknown>>>>;
	/** A version's archive, or undefined when it is no longer stored. */
	archive(version: ActiveVersion): Promise<Uint8Array | undefined>;
}

/** Reads the installed plugins from Postgres. */
export function createInstalledPluginSource(db: NodePgDatabase<typeof schema>): InstalledPluginSource {
	return {
		list: () =>
			db
				.select({ id: plugins.id, version: plugins.activeVersion, signedTextSha256: pluginVersions.signedTextSha256 })
				.from(plugins)
				.innerJoin(pluginVersions, and(eq(pluginVersions.pluginId, plugins.id), eq(pluginVersions.version, plugins.activeVersion)))
				.where(eq(plugins.enabled, true))
				.orderBy(asc(plugins.createdAt), asc(plugins.id)),

		async checkerSettings() {
			const rows = await db
				.select({ id: plugins.id, checkerSettings: plugins.checkerSettings })
				.from(plugins)
				.where(eq(plugins.enabled, true));
			return Object.fromEntries(rows.map(({ id, checkerSettings }) => [id, checkerSettings]));
		},

		async archive({ id, version, signedTextSha256 }) {
			const [row] = await db
				.select({ archive: pluginVersions.archive })
				.from(pluginVersions)
				.where(
					and(
						eq(pluginVersions.pluginId, id),
						eq(pluginVersions.version, version),
						// The plugin may have been removed since it was listed, and the same version installed again from other files.
						eq(pluginVersions.signedTextSha256, signedTextSha256),
					),
				);
			return row?.archive;
		},
	};
}
