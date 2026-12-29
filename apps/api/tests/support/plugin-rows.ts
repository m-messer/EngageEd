import { createHash } from "node:crypto";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { plugins, pluginVersions, type schema } from "@engageed/db";
import { signedText } from "@engageed/plugin-archive";
import type { TestArchive } from "./plugin-archives";

/**
 * Writes an enabled plugin's rows without trying its archive, for one that an
 * install would refuse, or that stopped working after it.
 */
export async function writePluginRows(
	db: NodePgDatabase<typeof schema>,
	{
		id,
		version = "1.0.0",
		archive,
		checkerSettings,
	}: { id: string; version?: string; archive: TestArchive; checkerSettings?: Record<string, string> },
): Promise<void> {
	const signedTextSha256 = createHash("sha256").update(signedText(archive.files)).digest("hex");
	await db.transaction(async (transaction) => {
		await transaction.insert(plugins).values({ id, activeVersion: version, ...(checkerSettings === undefined ? {} : { checkerSettings }) });
		await transaction.insert(pluginVersions).values({ pluginId: id, version, signedTextSha256, archive: archive.bytes });
	});
}
