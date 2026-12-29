import { describe, expect, it } from "vitest";
import { loadStoredPlugin, type StoredPluginLoad } from "../../src/index.js";
import { hasRun, newPublisher, pluginArchive, publisher, TICK, TOCK } from "../support/plugins.js";

/*
 * F15, slice registry: running an installed plugin's stored archive
 * (ADR-016). What makes an archive one that may run is tested with the
 * loader, in packages/plugin-archive.
 */

const trustedKeys = [publisher.trustedKey];

function reasonOf(load: StoredPluginLoad): string {
	if (load.status !== "refused") {
		throw new Error("The stored plugin was not refused.");
	}
	return load.reason;
}

describe("loadStoredPlugin", () => {
	it("gives the plugin its archive holds", async () => {
		const { bytes } = await pluginArchive(TICK);

		const load = await loadStoredPlugin({ id: TICK, version: "1.0.0", archive: bytes }, trustedKeys);

		expect(load).toMatchObject({ status: "loaded", plugin: { type: TICK } });
	});

	it.each([
		["plugin", { id: TOCK, version: "1.0.0" }],
		["version", { id: TICK, version: "1.0.1" }],
	])("refuses an archive of another %s than its row's, and never runs it", async (_what, row) => {
		const { bytes, label } = await pluginArchive(TICK);

		const reason = reasonOf(await loadStoredPlugin({ ...row, archive: bytes }, trustedKeys));

		expect(reason.trim()).not.toBe("");
		expect(hasRun(label)).toBe(false);
	});

	it("refuses an archive no trusted key signed, and never runs it", async () => {
		const { bytes, label } = await pluginArchive(TICK);
		const stranger = newPublisher("example-2026", "org.example");

		const reason = reasonOf(await loadStoredPlugin({ id: TICK, version: "1.0.0", archive: bytes }, [stranger.trustedKey]));

		expect(reason).not.toContain(stranger.trustedKey.publicKey);
		expect(hasRun(label)).toBe(false);
	});

	it("refuses bytes that are no archive", async () => {
		const load = await loadStoredPlugin({ id: TICK, version: "1.0.0", archive: new TextEncoder().encode("not an archive") }, trustedKeys);

		expect(reasonOf(load)).not.toContain("not an archive");
	});

	it("refuses code that throws, repeating nothing it threw", async () => {
		const { bytes } = await pluginArchive(TICK, { server: 'throw new Error("words of its own");' });

		const load = await loadStoredPlugin({ id: TICK, version: "1.0.0", archive: bytes }, trustedKeys);

		expect(reasonOf(load)).not.toContain("words of its own");
	});
});
