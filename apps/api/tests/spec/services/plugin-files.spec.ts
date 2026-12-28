import { createHash } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { type ArchiveFiles, signedText } from "@engageed/plugin-archive";
import type { ActiveVersion } from "@engageed/plugin-host";
import { shortHash } from "../../../src/services/installed-plugin-list";
import { createPluginFileStore, type PluginFileRequest, type PluginVersionRows } from "../../../src/services/plugin-files";
import { archiveOf, manifestOf, newPublisher, type Publisher, signedArchiveOf } from "../../support/plugin-archives";

// F15, slice host-modules (ADR-016): the browser files of installed plugins'
// versions, read from their stored archives, which are verified before any of
// their files is served and unpacked once for each version.

const TICK = "org.example.tick";
const CHUNK = "chunk-Ab12_x.mjs";
const publisher = newPublisher("example-2026", "org.example");
const stranger = newPublisher("example-2026", "org.example");

type Stored = ActiveVersion & { bytes: Uint8Array; files: ArchiveFiles };

/** A version of a plugin with a chunk, and a stylesheet when asked, signed by the publisher. */
async function storedVersion(version = "1.0.0", { stylesheet = true, signer = publisher, padding = 0 } = {}): Promise<Stored> {
	const { files } = await archiveOf({ manifest: manifestOf(TICK, version) }, signer);
	const text = new TextEncoder();
	const all = new Map(files);
	all.set(CHUNK, text.encode(`export const label = ${JSON.stringify("x".repeat(padding))};\n`));
	if (stylesheet) {
		all.set("web.css", text.encode(".tick { color: rebeccapurple; }\n"));
	}
	const signedTextSha256 = createHash("sha256").update(signedText(all)).digest("hex");
	return { id: TICK, version, signedTextSha256, files: all, bytes: await signedArchiveOf(all, signer) };
}

/** Stored versions kept in memory, counting what is read. */
class Rows implements PluginVersionRows {
	stored: Stored[];

	constructor(...stored: Stored[]) {
		this.stored = stored;
	}

	readonly signedTextSha256 = vi.fn(async (id: string, version: string) => this.find(id, version)?.signedTextSha256);

	readonly archive = vi.fn(async ({ id, version, signedTextSha256 }: ActiveVersion) => {
		const found = this.find(id, version);
		return found?.signedTextSha256 === signedTextSha256 ? found.bytes : undefined;
	});

	private find(id: string, version: string): Stored | undefined {
		return this.stored.find((row) => row.id === id && row.version === version);
	}
}

function storeOver(rows: Rows, options: { trusted?: Publisher[]; maxCachedBytes?: number } = {}) {
	const logged: string[] = [];
	const store = createPluginFileStore({
		rows,
		trustedKeys: (options.trusted ?? [publisher]).map(({ trustedKey }) => trustedKey),
		log: (line) => logged.push(line),
		maxCachedBytes: options.maxCachedBytes,
	});
	return { store, logged };
}

function requestOf(stored: Stored, name: string): PluginFileRequest {
	return { id: stored.id, version: stored.version, hash: shortHash(stored.signedTextSha256), name };
}

function text(contents: Uint8Array | undefined): string | undefined {
	return contents === undefined ? undefined : new TextDecoder().decode(contents);
}

describe("a plugin file store", () => {
	let tick: Stored;

	beforeAll(async () => {
		tick = await storedVersion();
	});

	it("gives each browser file as it was signed, as JavaScript or CSS", async () => {
		const { store } = storeOver(new Rows(tick));

		for (const [name, type] of [
			["web.mjs", "text/javascript; charset=utf-8"],
			[CHUNK, "text/javascript; charset=utf-8"],
			["web.css", "text/css; charset=utf-8"],
		]) {
			const file = await store.file(requestOf(tick, name));
			expect(text(file?.contents), name).toBe(text(tick.files.get(name)));
			expect(file?.contentType, name).toBe(type);
		}
	});

	it("never gives the server code, the manifest, the signature or a file the version does not hold", async () => {
		const { store } = storeOver(new Rows(tick));

		for (const name of ["server.mjs", "manifest.json", "SIGNATURE", "nothing.mjs", "WEB.MJS", "web.js", "", "../web.mjs", "web.mjs/"]) {
			expect(await store.file(requestOf(tick, name)), name).toBeUndefined();
		}
	});

	it("gives nothing for another hash, id or version, without reading an archive", async () => {
		const rows = new Rows(tick);
		const { store } = storeOver(rows);
		const hash = shortHash(tick.signedTextSha256);

		for (const request of [
			{ ...requestOf(tick, "web.mjs"), hash: "0".repeat(hash.length) },
			{ ...requestOf(tick, "web.mjs"), hash: hash.toUpperCase() },
			{ ...requestOf(tick, "web.mjs"), hash: hash.slice(0, -1) },
			{ ...requestOf(tick, "web.mjs"), hash: `${hash}0` },
			{ ...requestOf(tick, "web.mjs"), hash: tick.signedTextSha256 },
			{ ...requestOf(tick, "web.mjs"), id: "org.example.nothing" },
			{ ...requestOf(tick, "web.mjs"), version: "1.0.1" },
		]) {
			expect(await store.file(request), JSON.stringify(request)).toBeUndefined();
		}
		expect(rows.archive).not.toHaveBeenCalled();
	});

	it("asks the rows nothing for an id or version no plugin could have", async () => {
		const rows = new Rows(tick);
		const { store } = storeOver(rows);

		for (const request of [
			{ ...requestOf(tick, "web.mjs"), id: `${TICK}\u0000` },
			{ ...requestOf(tick, "web.mjs"), id: "" },
			{ ...requestOf(tick, "web.mjs"), version: "1.0.0\u0000" },
			{ ...requestOf(tick, "web.mjs"), version: "latest" },
		]) {
			expect(await store.file(request), JSON.stringify(request)).toBeUndefined();
		}
		expect(rows.signedTextSha256).not.toHaveBeenCalled();
	});

	it("unpacks a version's archive once, however many of its files are asked for at once", async () => {
		const rows = new Rows(tick);
		const { store } = storeOver(rows);

		await Promise.all([store.file(requestOf(tick, "web.mjs")), store.file(requestOf(tick, CHUNK))]);
		await store.file(requestOf(tick, "web.css"));
		expect(await store.stylesheet(tick)).toBe(true);

		expect(rows.archive).toHaveBeenCalledTimes(1);
	});

	it("checks the version is still stored on every request, so a removed plugin's files stop at once", async () => {
		const rows = new Rows(tick);
		const { store } = storeOver(rows);
		expect(await store.file(requestOf(tick, "web.mjs"))).toBeDefined();

		rows.stored = [];

		expect(await store.file(requestOf(tick, "web.mjs"))).toBeUndefined();
	});

	it("gives only the new files of a version stored again from other files", async () => {
		const rows = new Rows(tick);
		const { store } = storeOver(rows);
		await store.file(requestOf(tick, "web.mjs"));
		const again = await storedVersion("1.0.0", { stylesheet: false });

		rows.stored = [again];

		expect(await store.file(requestOf(tick, "web.mjs"))).toBeUndefined();
		expect(await store.file(requestOf(again, "web.mjs"))).toBeDefined();
		expect(await store.file(requestOf(again, "web.css"))).toBeUndefined();
	});

	it("says whether a version has a stylesheet", async () => {
		const plain = await storedVersion("2.0.0", { stylesheet: false });
		const { store } = storeOver(new Rows(tick, plain));

		expect(await store.stylesheet(tick)).toBe(true);
		expect(await store.stylesheet(plain)).toBe(false);
	});

	it("serves nothing of an archive whose signature is not trusted, logging the plugin once without its contents", async () => {
		const forged = await storedVersion("1.0.0", { signer: stranger });
		const rows = new Rows(forged);
		const { store, logged } = storeOver(rows);

		expect(await store.file(requestOf(forged, "web.mjs"))).toBeUndefined();
		expect(await store.file(requestOf(forged, CHUNK))).toBeUndefined();
		expect(await store.stylesheet(forged)).toBe(false);

		expect(rows.archive).toHaveBeenCalledTimes(1);
		expect(logged).toHaveLength(1);
		expect(logged[0]).toContain(JSON.stringify(TICK));
		expect(logged[0]).not.toContain("rebeccapurple");
	});

	it("serves nothing of an archive whose signed text is not the row's", async () => {
		const other = await storedVersion();
		const rows = new Rows({ ...tick, bytes: other.bytes });
		const { store, logged } = storeOver(rows);

		expect(await store.file(requestOf(tick, "web.mjs"))).toBeUndefined();
		expect(logged).toHaveLength(1);
	});

	it("serves nothing of an archive of another plugin or version than its row", async () => {
		const other = await storedVersion("1.0.1");
		const rows = new Rows({ ...other, version: "1.0.0" });
		const { store } = storeOver(rows);

		expect(await store.file({ ...requestOf(other, "web.mjs"), version: "1.0.0" })).toBeUndefined();
	});

	it("keeps no more than its limit of files, reading again what it let go of", async () => {
		const big = await storedVersion("1.0.0", { padding: 4000 });
		const bigger = await storedVersion("2.0.0", { padding: 4000 });
		const rows = new Rows(big, bigger);
		const { store } = storeOver(rows, { maxCachedBytes: 6000 });

		await store.file(requestOf(big, "web.mjs"));
		await store.file(requestOf(big, "web.mjs"));
		expect(rows.archive).toHaveBeenCalledTimes(1);

		await store.file(requestOf(bigger, "web.mjs"));
		await store.file(requestOf(big, "web.mjs"));

		expect(rows.archive).toHaveBeenCalledTimes(3);
	});

	it("still serves a version too big to keep", async () => {
		const big = await storedVersion("1.0.0", { padding: 4000 });
		const { store } = storeOver(new Rows(big), { maxCachedBytes: 1000 });

		expect(text((await store.file(requestOf(big, CHUNK)))?.contents)).toBe(text(big.files.get(CHUNK)));
	});

	it("passes on a failure to read the rows, and reads again on the next request", async () => {
		const rows = new Rows(tick);
		rows.archive.mockRejectedValueOnce(new Error("down"));
		const { store } = storeOver(rows);

		await expect(store.file(requestOf(tick, "web.mjs"))).rejects.toThrow("down");
		expect(await store.file(requestOf(tick, "web.mjs"))).toBeDefined();
	});
});
