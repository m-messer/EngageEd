import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { readArchive } from "../../src/index.js";
import {
	archiveOf,
	bytesOf,
	hasControlCharacter,
	refusal,
	sampleEntries,
	sampleFiles,
	sampleManifest,
	tarOf,
	type TarEntry,
} from "../support/archives.js";

const MEBIBYTE = 1024 * 1024;

/** A valid archive's entries with one more. */
function withEntry(entry: TarEntry): TarEntry[] {
	return [...sampleEntries(), entry];
}

describe("readArchive: entries that are not plain files (P2)", () => {
	it.each([
		{ kind: "a symbolic link", entry: { name: "chunk.mjs", type: "symlink", linkname: "/etc/passwd" } },
		{ kind: "a hard link", entry: { name: "chunk.mjs", type: "link", linkname: "server.mjs" } },
		{ kind: "a folder", entry: { name: "chunk.mjs", type: "directory" } },
		{ kind: "a named pipe", entry: { name: "chunk.mjs", type: "fifo" } },
		{ kind: "a character device", entry: { name: "chunk.mjs", type: "character-device" } },
	] satisfies { kind: string; entry: TarEntry }[])("refuses $kind, though its name is allowed", async ({ entry }) => {
		const bytes = await archiveOf(withEntry(entry));

		await refusal(() => readArchive(bytes), "not_a_file");
	});
});

describe("readArchive: names (P2)", () => {
	it.each([
		"/server.mjs",
		"/etc/passwd",
		"../chunk.mjs",
		"..",
		"./chunk.mjs",
		"assets/chunk.mjs",
		"assets/../chunk.mjs",
		"assets\\chunk.mjs",
		"C:\\chunk.mjs",
	])("refuses the path %j", async (name) => {
		const bytes = await archiveOf(withEntry({ name }));

		await refusal(() => readArchive(bytes), "unexpected_file");
	});

	it.each([
		"README.md",
		"package.json",
		"chunk.js",
		"chunk.cjs",
		"chunk.MJS",
		"chunk.mjs.map",
		"other.css",
		"Manifest.json",
		"signature",
		".mjs",
		".hidden.mjs",
		"-chunk.mjs",
		"a chunk.mjs",
		"chunk%2f.mjs",
		"chunk?.mjs",
		"chünk.mjs",
		// A line break in a name could forge a line of the signed text.
		"chunk\n.mjs",
		`${"c".repeat(97)}.mjs`,
	])("refuses the unexpected file %j", async (name) => {
		const bytes = await archiveOf(withEntry({ name }));

		await refusal(() => readArchive(bytes), "unexpected_file");
	});

	// Chunk names are what a bundler writes: at most 100 characters, ASCII
	// letters, digits, "-", "_" and ".", starting with a letter, a digit or "_".
	it.each([
		"chunk.mjs",
		"Answer-Bx12_z-9.mjs",
		"Answer.vue_vue_type_script_setup_true_lang-D4.mjs",
		"_plugin-vue_export-helper-DlAUqK2U.mjs",
		"3d-view.mjs",
		`${"c".repeat(96)}.mjs`,
	])("allows the web chunk %j", async (name) => {
		const bytes = await archiveOf(withEntry({ name, contents: bytesOf("export {};") }));

		expect((await readArchive(bytes)).files.has(name)).toBe(true);
	});

	it.each(["manifest.json", "server.mjs", "web.css", "Answer-Bx12_z.mjs", "SIGNATURE"])("refuses %s twice", async (name) => {
		const original = sampleEntries().find((entry) => entry.name === name);
		const bytes = await archiveOf(withEntry({ name, contents: original?.contents }));

		const refused = await refusal(() => readArchive(bytes), "duplicate_file");

		expect(refused.message).toContain(name);
	});
});

describe("readArchive: files that must be there (P2)", () => {
	it.each(["manifest.json", "server.mjs", "web.mjs", "SIGNATURE"])("refuses an archive without %s, naming it", async (name) => {
		const bytes = await archiveOf(sampleEntries().filter((entry) => entry.name !== name));

		const refused = await refusal(() => readArchive(bytes), "missing_file");

		expect(refused.message).toContain(name);
	});

	it("refuses an archive with no files", async () => {
		const bytes = await archiveOf([]);

		await refusal(() => readArchive(bytes), "missing_file");
	});

	it("reads an archive without web.css or chunks", async () => {
		const required = ["manifest.json", "server.mjs", "web.mjs", "SIGNATURE"];
		const bytes = await archiveOf(sampleEntries().filter((entry) => required.includes(entry.name)));

		expect([...(await readArchive(bytes)).files.keys()].sort()).toEqual(["manifest.json", "server.mjs", "web.mjs"]);
	});
});

describe("readArchive: the manifest (P2)", () => {
	const { publisher: _publisher, ...withoutPublisher } = sampleManifest;

	it.each([
		{ problem: "has no publisher", manifest: withoutPublisher, field: "publisher" },
		{ problem: "has a bad id", manifest: { ...sampleManifest, id: "Sample" }, field: "id" },
		{ problem: "has an unknown field", manifest: { ...sampleManifest, colour: "red" }, field: "colour" },
	])("refuses one that $problem, naming the field", async ({ manifest, field }) => {
		const bytes = await archiveOf(sampleEntries(sampleFiles(manifest)));

		const refused = await refusal(() => readArchive(bytes), "invalid_manifest");

		expect(refused.message).toContain(field);
	});

	it.each(["", "{", "null", "[]"])("refuses one whose text is %j", async (text) => {
		const files = sampleFiles().set("manifest.json", bytesOf(text));
		const bytes = await archiveOf(sampleEntries(files));

		await refusal(() => readArchive(bytes), "invalid_manifest");
	});
});

describe("readArchive: bytes that are not a whole archive (P2)", () => {
	it("refuses no bytes at all", async () => {
		await refusal(() => readArchive(new Uint8Array()), "unreadable");
	});

	it("refuses bytes that are not gzip, a plain tar included", async () => {
		await refusal(() => readArchive(bytesOf("PK not a gzip file")), "unreadable");
		const plainTar = await tarOf(sampleEntries());
		await refusal(() => readArchive(plainTar), "unreadable");
	});

	it("refuses gzip that does not hold a tar", async () => {
		const bytes = gzipSync("This is a letter, not an archive. ".repeat(100));

		await refusal(() => readArchive(bytes), "unreadable");
	});

	it("refuses an archive cut short anywhere in its compressed bytes", async () => {
		const bytes = await archiveOf(sampleEntries());

		for (const length of [5, 20, Math.floor(bytes.length / 2), bytes.length - 1]) {
			await refusal(() => readArchive(bytes.subarray(0, length)), "unreadable");
		}
	});

	it("refuses a tar that stops inside a file, though its gzip is whole", async () => {
		const tar = await tarOf([...sampleEntries(), { name: "last.mjs", contents: new Uint8Array(5000) }]);
		// The end of the tar is two empty blocks after the last file's ten.
		const bytes = gzipSync(tar.subarray(0, tar.length - 1024 - 2048));

		await refusal(() => readArchive(bytes), "unreadable");
	});

	it("refuses an archive whose compressed bytes were damaged", async () => {
		const bytes = Uint8Array.from(await archiveOf(sampleEntries()));
		// The gzip trailer: the checksum of the contents, then their length.
		bytes[bytes.length - 8] ^= 0xff;

		await refusal(() => readArchive(bytes), "unreadable");
	});
});

describe("readArchive: the size limit (P2)", () => {
	it("reads an archive that unpacks to the limit exactly", async () => {
		const tar = await tarOf(sampleEntries());

		const archive = await readArchive(gzipSync(tar), { maxUnpackedBytes: tar.length });

		expect(archive.manifest).toEqual(sampleManifest);
	});

	it("refuses an archive whose files together are over the limit, though each is under it", async () => {
		const half = new Uint8Array(6000);
		const files = sampleFiles().set("first.mjs", half).set("second.mjs", half);
		const bytes = await archiveOf(sampleEntries(files));

		await refusal(() => readArchive(bytes, { maxUnpackedBytes: 10_000 }), "too_large");
	});

	// Each bomb's compressed bytes are cut short well after the limit. A reader
	// that stops at the limit never sees the cut; one that unpacks everything
	// first finds the archive damaged and gives another code.
	it("stops unpacking a gzip bomb in a file at the limit", async () => {
		const files = sampleFiles().set("web.mjs", new Uint8Array(32 * MEBIBYTE));
		const bomb = await archiveOf(sampleEntries(files));
		const cut = bomb.subarray(0, bomb.length - 200);

		await refusal(() => readArchive(cut, { maxUnpackedBytes: 64 * MEBIBYTE }), "unreadable");
		await refusal(() => readArchive(cut, { maxUnpackedBytes: MEBIBYTE }), "too_large");
	});

	it("stops unpacking at the limit when the bomb is padding after the last file", async () => {
		const tar = await tarOf(sampleEntries());
		const bomb = gzipSync(Buffer.concat([tar, Buffer.alloc(32 * MEBIBYTE)]));

		await refusal(() => readArchive(bomb.subarray(0, bomb.length - 200), { maxUnpackedBytes: MEBIBYTE }), "too_large");
	});

	it("has a limit when it is given none", async () => {
		// A gzip file may be several joined together, so a gibibyte of padding is one compressed mebibyte repeated.
		const padding = gzipSync(Buffer.alloc(MEBIBYTE));
		const tar = gzipSync(await tarOf(sampleEntries()));
		const bomb = Buffer.concat([tar, ...Array.from({ length: 1024 }, () => padding)]);

		await refusal(() => readArchive(bomb), "too_large");
	}, 30_000);
});

describe("readArchive: messages are safe to print", () => {
	const escape = "\u001b[2J\r\n";

	it("does not repeat control characters from a file's name", async () => {
		const bytes = await archiveOf(withEntry({ name: `chunk${escape}.mjs` }));

		const refused = await refusal(() => readArchive(bytes), "unexpected_file");

		expect(hasControlCharacter(refused.message)).toBe(false);
	});

	it("does not repeat control characters from the manifest", async () => {
		const bytes = await archiveOf(sampleEntries(sampleFiles({ ...sampleManifest, [`colour${escape}`]: "red" })));

		const refused = await refusal(() => readArchive(bytes), "invalid_manifest");

		expect(hasControlCharacter(refused.message)).toBe(false);
	});
});
