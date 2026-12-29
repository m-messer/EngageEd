import { describe, expect, it, vi } from "vitest";
import type { ActiveVersion } from "@engageed/plugin-host";
import { createInstalledPluginList, PLUGIN_HASH_LENGTH, shortHash } from "../../../src/services/installed-plugin-list";

// F15, slice host-modules (ADR-016): what `GET /api/plugins` lists, taken
// from the request's snapshot of the plugins, so the list and the digest every
// response carries always agree.

const TICK: ActiveVersion = { id: "org.example.tick", version: "1.0.0", signedTextSha256: "a".repeat(64) };
const TOCK: ActiveVersion = { id: "org.example.tock", version: "2.0.0", signedTextSha256: "0123456789abcdef".repeat(4) };

type Snapshot = { digest: string; installed: readonly ActiveVersion[]; loaded: readonly ActiveVersion[] };

describe("a version's short hash", () => {
	it("is the start of its signed text's SHA-256", () => {
		expect(shortHash(TOCK.signedTextSha256)).toBe(TOCK.signedTextSha256.slice(0, PLUGIN_HASH_LENGTH));
		expect(PLUGIN_HASH_LENGTH).toBeGreaterThanOrEqual(12);
	});
});

describe("the installed plugins' list", () => {
	it("lists the snapshot's plugins in its order, with its digest, whether each has a stylesheet, and its short hash", async () => {
		const snapshot: Snapshot = { digest: "digest-1", installed: [TOCK, TICK], loaded: [TOCK, TICK] };
		const list = createInstalledPluginList({
			current: () => snapshot,
			stylesheet: async ({ id }) => id === TICK.id,
		});

		expect(await list.list()).toEqual({
			digest: "digest-1",
			plugins: [
				{ id: TOCK.id, version: "2.0.0", stylesheet: false, hash: shortHash(TOCK.signedTextSha256) },
				{ id: TICK.id, version: "1.0.0", stylesheet: true, hash: shortHash(TICK.signedTextSha256) },
			],
		});
	});

	it("leaves out a plugin the table enables that this process did not load, and keeps the digest of the whole table", async () => {
		const snapshot: Snapshot = { digest: "digest-of-both", installed: [TOCK, TICK], loaded: [TICK] };
		const stylesheet = vi.fn(async () => false);
		const list = createInstalledPluginList({ current: () => snapshot, stylesheet });

		expect(await list.list()).toEqual({
			digest: "digest-of-both",
			plugins: [{ id: TICK.id, version: "1.0.0", stylesheet: false, hash: shortHash(TICK.signedTextSha256) }],
		});
		expect(stylesheet).toHaveBeenCalledTimes(1);
	});

	it("asks about stylesheets once for each snapshot", async () => {
		let snapshot: Snapshot = { digest: "digest-1", installed: [TICK], loaded: [TICK] };
		const stylesheet = vi.fn(async () => true);
		const list = createInstalledPluginList({ current: () => snapshot, stylesheet });

		await list.list();
		await list.list();
		expect(stylesheet).toHaveBeenCalledTimes(1);

		snapshot = { digest: "digest-2", installed: [TICK, TOCK], loaded: [TICK, TOCK] };
		expect((await list.list()).digest).toBe("digest-2");
		expect(stylesheet).toHaveBeenCalledTimes(3);
	});

	it("asks again after a failure, which it passes on", async () => {
		const snapshot: Snapshot = { digest: "digest-1", installed: [TICK], loaded: [TICK] };
		const stylesheet = vi.fn<(version: ActiveVersion) => Promise<boolean>>().mockRejectedValueOnce(new Error("down")).mockResolvedValue(true);
		const list = createInstalledPluginList({ current: () => snapshot, stylesheet });

		await expect(list.list()).rejects.toThrow("down");
		expect((await list.list()).plugins[0].stylesheet).toBe(true);
	});
});
