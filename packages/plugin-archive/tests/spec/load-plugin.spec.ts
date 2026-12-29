import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join, sep } from "node:path";
import type { PluginManifest } from "@engageed/plugin-sdk";
import { afterAll, describe, expect, it } from "vitest";
import { expectedSignedText, newKeyPair, sampleManifest } from "../support/archives.js";
import { importsIn, removeTemporaryFolders, repositoryRoot } from "../support/built.js";
import { loadInHost, pluginFiles, serverSource, signedBy, trustedFor, type HostOutcome } from "../support/load-host.js";

/*
 * F15, slice store: turning an archive into the plugin the API and the
 * worker run (ADR-016), in a CommonJS process like theirs.
 */

const keyPair = newKeyPair();
const trustedKeys = trustedFor(keyPair);

/** Loads one plugin, signed by the trusted key, from the files. */
async function loadFiles(files: ReadonlyMap<string, Uint8Array>): Promise<HostOutcome> {
	return loadInHost([await signedBy(keyPair, files)], trustedKeys);
}

/** Checks that the one archive was refused for the reason, and gives the message. */
function refusalIn({ results }: HostOutcome, name: string, code: string): string {
	expect(results).toHaveLength(1);
	expect(results[0].error).toMatchObject({ name, code });
	const message = results[0].error?.message ?? "";
	expect(message.endsWith("."), message).toBe(true);
	return message;
}

afterAll(() => {
	removeTemporaryFolders();
});

describe("loadServerPlugin", () => {
	it("gives the default export of server.mjs, on the host's own copy of the SDK", async () => {
		const { results } = await loadFiles(pluginFiles());

		expect(results).toEqual([
			{ manifest: sampleManifest, type: sampleManifest.id, sharesAnswerError: true, sharesCheckerError: true, registered: true },
		]);
	});

	it("loads code that awaits at its top level, which a require would refuse", async () => {
		const { results } = await loadFiles(pluginFiles({ server: serverSource({ before: "await Promise.resolve();" }) }));

		expect(results[0]).toMatchObject({ registered: true });
	});

	it("loads a pre-release version with build metadata, whose characters a path or an address may treat specially", async () => {
		const manifest: PluginManifest = { ...sampleManifest, version: "1.0.0-rc.1+build.5" };

		const { results } = await loadFiles(pluginFiles({ manifest, server: serverSource({ manifest }) }));

		expect(results[0]).toMatchObject({ manifest });
	});

	it("keeps the files in a folder only its own user can open, new for each process, named by the id, the version and the signed text", async () => {
		const files = pluginFiles();
		const archive = await signedBy(keyPair, files);

		const processes = [loadInHost([archive], trustedKeys), loadInHost([archive], trustedKeys)];

		expect(processes.map(({ results }) => results[0].error)).toEqual([undefined, undefined]);
		const [first, second] = processes.map(({ runs }) => runs[0]);
		expect(first.privateFolderMode).toBe(0o700);
		expect(first.file).toContain(sampleManifest.id);
		expect(first.file).toContain(sampleManifest.version);
		expect(first.file).toContain(createHash("sha256").update(expectedSignedText(files)).digest("hex"));
		expect(first.file.split(sep).at(-1)).toBe("server.mjs");
		expect(second.file).not.toBe(first.file);
	});

	it("runs the same files once, and other files of the same version as themselves", async () => {
		const first = await signedBy(keyPair, pluginFiles({ server: serverSource({ label: "first" }) }));
		const other = await signedBy(keyPair, pluginFiles({ server: serverSource({ label: "other" }) }));

		const { results, runs } = loadInHost([first, first, other], trustedKeys);

		expect(results.map(({ registered }) => registered)).toEqual([true, true, true]);
		expect(runs.map(({ label }) => label)).toEqual(["first", "other"]);
	});

	it("loads the same archive twice at once", async () => {
		const archive = await signedBy(keyPair, pluginFiles());

		const { results } = loadInHost([archive, archive], trustedKeys, true);

		expect(results.map(({ registered }) => registered)).toEqual([true, true]);
	});
});

describe("loadServerPlugin: code it never runs", () => {
	it("is an archive that no trusted key signed", async () => {
		const outcome = loadInHost([await signedBy(newKeyPair(), pluginFiles())], trustedKeys);

		refusalIn(outcome, "PluginArchiveError", "signature_mismatch");
		expect(outcome.runs).toEqual([]);
	});

	it("is any archive when no key is trusted", async () => {
		const outcome = loadInHost([await signedBy(keyPair, pluginFiles())], []);

		refusalIn(outcome, "PluginArchiveError", "unknown_key");
		expect(outcome.runs).toEqual([]);
	});

	it.each([
		["its server code", { server: `${serverSource()}\nexport const load = () => import("node:fs");` }],
		["its browser code", { web: 'import "zod";' }],
	])("is an archive whose %s imports what the host does not give", async (_where, changes) => {
		const outcome = await loadFiles(pluginFiles(changes));

		refusalIn(outcome, "PluginLoadError", "import_not_allowed");
		expect(outcome.runs).toEqual([]);
	});
});

describe("loadServerPlugin: server code that is not the plugin", () => {
	it.each([
		["an error", 'throw new Error("words of the plugin\'s own");'],
		["null", "throw null;"],
		["an error after a wait", 'await Promise.resolve();\nthrow new Error("words of the plugin\'s own");'],
	])("refuses code that throws %s, without repeating it", async (_what, before) => {
		const message = refusalIn(await loadFiles(pluginFiles({ server: serverSource({ before }) })), "PluginLoadError", "server_failed");

		expect(message).toContain(sampleManifest.id);
		expect(message).not.toContain("words of the plugin");
	});

	it("refuses code that asks the SDK for something it does not have", async () => {
		const server = 'import { notInTheSdk } from "@engageed/plugin-sdk";\nexport default notInTheSdk;';

		refusalIn(await loadFiles(pluginFiles({ server })), "PluginLoadError", "server_failed");
	});

	it.each([
		["no default export", "export const plugin = {};"],
		["a default export that is null", "export default null;"],
		["a default export that is a function", "export default () => ({});"],
		["a default export without a manifest", "export default { type: 'uk.ac.kcl.sample' };"],
	])("refuses %s", async (_what, server) => {
		const message = refusalIn(await loadFiles(pluginFiles({ server })), "PluginLoadError", "not_a_plugin");

		expect(message).toContain(sampleManifest.id);
	});

	it.each([
		["id", { ...sampleManifest, id: "uk.ac.kcl.other" }],
		["version", { ...sampleManifest, version: "2.0.0" }],
		["requires", { ...sampleManifest, requires: "^1.0.0 || ^2.0.0" }],
		["homepage", { ...sampleManifest, homepage: "https://example.org" }],
	])("refuses a manifest whose %s is not the archive's", async (_field, manifest) => {
		const message = refusalIn(
			await loadFiles(pluginFiles({ server: serverSource({ manifest }) })),
			"PluginLoadError",
			"manifest_differs",
		);

		expect(message).toContain("manifest.json");
	});

	// The build writes the manifest as the schema reads it, which orders the fields and trims the text.
	it("takes a manifest that differs only in the order of its fields and the spaces around its text", async () => {
		const manifest = { ...Object.fromEntries(Object.entries(sampleManifest).reverse()), name: ` ${sampleManifest.name} ` };

		const { results } = await loadFiles(pluginFiles({ server: serverSource({ manifest }) }));

		expect(results[0]).toMatchObject({ registered: true });
	});
});

describe("the load entry", () => {
	const packageRoot = join(repositoryRoot, "packages/plugin-archive");
	const { dependencies } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { dependencies: Record<string, string> };

	// The images install no devDependencies, so a parser left among them would be missing there only.
	it("imports only Node's modules and packages the images install", () => {
		const specifiers = importsIn(readFileSync(join(packageRoot, "dist/load.js"), "utf8")).map(({ specifier }) => specifier ?? "");
		const packages = specifiers.filter((specifier) => !specifier.startsWith(".") && !specifier.startsWith("node:") && specifier !== "");

		for (const specifier of packages) {
			expect(builtinModules, `${specifier} without its node: prefix`).not.toContain(specifier);
			const parts = specifier.split("/");
			expect(Object.keys(dependencies)).toContain(specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]);
		}
	});
});
