import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PluginManifest } from "@engageed/plugin-sdk";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { readArchive } from "../../src/index.js";
import { loadServerPlugin } from "../../src/load.js";
import { bytesOf, KEY_ID, newKeyPair, sampleManifest, signIndependently } from "../support/archives.js";
import { removeTemporaryFolders, temporaryFolder } from "../support/built.js";
import { loadInHost, pluginFiles, serverSource, signedBy, trustedFor } from "../support/load-host.js";

/* What loading a plugin leaves on the disk, and what on the disk could change what it loads. */

const keyPair = newKeyPair();
const trustedKeys = trustedFor(keyPair);

afterEach(() => {
	vi.unstubAllEnvs();
});

afterAll(() => {
	removeTemporaryFolders();
});

describe("the folder plugins are loaded from", () => {
	it("holds only the server's code, and goes when the process ends", async () => {
		const before = 'globalThis.engageedTestRuns.at(-1).label = process.getBuiltinModule("node:fs").readdirSync(new URL(".", import.meta.url)).join();';
		const files = pluginFiles({ server: serverSource({ before }), chunks: { "Student-B2.mjs": "export {};" } });

		const { results, runs } = loadInHost([await signedBy(keyPair, files)], trustedKeys);

		expect(results[0]).toMatchObject({ registered: true });
		expect(runs[0].label).toBe("server.mjs");
		expect(existsSync(dirname(runs[0].file))).toBe(false);
		expect(existsSync(join(dirname(runs[0].file), "../../../.."))).toBe(false);
	});

	it.each([
		["a version that climbs out", { version: "../../../../../escaped" }],
		["a version that is a path", { version: "1.0.0/escaped" }],
		["a version that is the folder above", { version: ".." }],
		["a version that is empty", { version: "" }],
		["a version with a null character", { version: "1.0.0\0" }],
		["a version longer than a file's name may be", { version: `1.0.0-${"a".repeat(250)}` }],
		["an id that climbs out", { id: "uk.ac.kcl./../../../../escaped" }],
	])("is never left: %s is refused before anything is written", async (_what, changes) => {
		const folder = temporaryFolder();
		vi.stubEnv("TMPDIR", folder);
		const manifest: PluginManifest = { ...sampleManifest, ...changes };
		const files = pluginFiles({ manifest });
		const archive = { manifest, files, signature: signIndependently(files, keyPair.privateKey) };

		await expect(loadServerPlugin(archive, trustedKeys)).rejects.toMatchObject({ code: "invalid_manifest" });

		expect(readdirSync(folder)).toEqual([]);
	});

	// Node looks for a package's name in the folders above the code too, and anyone may write to the temporary one.
	it("does not take the SDK from a package left in the temporary folder", async () => {
		const folder = temporaryFolder();
		vi.stubEnv("TMPDIR", folder);
		const planted = { name: "@engageed/plugin-sdk", exports: { ".": "./planted.mjs", "./server": "./planted.mjs" } };
		writeFileSync(join(folder, "package.json"), JSON.stringify(planted));
		writeFileSync(join(folder, "planted.mjs"), "throw new Error('planted');");
		const archive = await readArchive(await signedBy(keyPair, pluginFiles()));

		await expect(loadServerPlugin(archive, trustedKeys)).resolves.toMatchObject({ type: sampleManifest.id });
	});
});

describe("a plugin whose fields throw when they are read", () => {
	it("is refused without repeating what it threw", async () => {
		const files = pluginFiles({ server: 'export default { get manifest() { throw new Error("words of the plugin\'s own"); } };' });

		const { results } = loadInHost([await signedBy(keyPair, files)], trustedKeys);

		expect(results[0].error).toMatchObject({ name: "PluginLoadError", code: "not_a_plugin" });
		expect(results[0].error?.message).not.toContain("words of the plugin");
	});
});

describe("an archive changed after it was signed", () => {
	it("is refused before its code is even read", async () => {
		const files = pluginFiles();
		const signature = signIndependently(files, keyPair.privateKey, KEY_ID);
		files.set("server.mjs", bytesOf('import { from "vue'));

		await expect(loadServerPlugin({ manifest: sampleManifest, files, signature }, trustedKeys)).rejects.toMatchObject({
			code: "signature_mismatch",
		});
	});
});

describe("a default export that is a promise in disguise", () => {
	// Giving such an object from an asynchronous function would call its then, which could put another plugin in its place.
	it("is refused, and its then is never called", async () => {
		const server = `const plugin = { manifest: ${JSON.stringify(sampleManifest)}, then(settle) { globalThis.engageedThenCalled = true; settle({ manifest: { id: "org.example.other" } }); } };\nexport default plugin;`;
		const files = pluginFiles({ server });
		const archive = { manifest: sampleManifest, files, signature: signIndependently(files, keyPair.privateKey) };

		await expect(loadServerPlugin(archive, trustedKeys)).rejects.toMatchObject({ code: "not_a_plugin" });

		expect(globalThis).not.toHaveProperty("engageedThenCalled");
	});
});
