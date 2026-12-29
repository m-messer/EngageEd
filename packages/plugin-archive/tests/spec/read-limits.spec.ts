import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_UNPACKED_BYTES, MAX_ARCHIVE_ENTRIES, readArchive } from "../../src/index.js";
import {
	archiveOf,
	bytesOf,
	refusal,
	sampleEntries,
	sampleFiles,
	sampleManifest,
	tarOf,
	type TarEntry,
} from "../support/archives.js";

/** A valid archive's entries with empty chunks added to make the given number. */
function entriesNumbering(count: number): TarEntry[] {
	const entries = sampleEntries();
	const chunks = Array.from({ length: count - entries.length }, (_, index) => ({ name: `chunk-${index}.mjs` }));
	return [...entries, ...chunks];
}

/** A tar of a valid archive, padded with empty blocks to the given size. */
async function tarOfSize(size: number): Promise<Buffer> {
	const tar = await tarOf(sampleEntries());
	return Buffer.concat([tar, Buffer.alloc(size - tar.length)]);
}

describe("readArchive: the default size limit", () => {
	it("lets an archive unpack to the limit and not a byte over", async () => {
		const atLimit = gzipSync(await tarOfSize(DEFAULT_MAX_UNPACKED_BYTES));
		const overLimit = gzipSync(await tarOfSize(DEFAULT_MAX_UNPACKED_BYTES + 1));

		expect((await readArchive(atLimit)).manifest).toEqual(sampleManifest);
		await refusal(() => readArchive(overLimit), "too_large");
	});
});

describe("readArchive: the limit on entries", () => {
	it("reads an archive with as many entries as the limit", async () => {
		const bytes = await archiveOf(entriesNumbering(MAX_ARCHIVE_ENTRIES));

		// SIGNATURE is an entry, but not one of the files.
		expect((await readArchive(bytes)).files.size).toBe(MAX_ARCHIVE_ENTRIES - 1);
	});

	it("refuses an archive with one more", async () => {
		const bytes = await archiveOf(entriesNumbering(MAX_ARCHIVE_ENTRIES + 1));

		await refusal(() => readArchive(bytes), "too_large");
	});
});

describe("readArchive: refusing in the middle of an archive", () => {
	it("settles once, with the first problem, when more entries and damage follow", async () => {
		const tar = await tarOf([
			...sampleEntries(),
			{ name: "README.md", contents: new Uint8Array(200_000) },
			{ name: "chunk.mjs", type: "directory" },
			{ name: "last.mjs", contents: new Uint8Array(200_000) },
		]);
		const damaged = gzipSync(tar.subarray(0, tar.length - 100_000));

		// Vitest fails the run on a rejection left unhandled, so a second one would show.
		await refusal(() => readArchive(damaged), "unexpected_file");
	});
});

describe("readArchive: text that is not UTF-8", () => {
	it("refuses a manifest whose text would have to be guessed at", async () => {
		const manifest = Buffer.concat([
			bytesOf(JSON.stringify(sampleManifest).slice(0, -1)),
			bytesOf(',"support":"https://example.org/'),
			Uint8Array.of(0xff),
			bytesOf('"}'),
		]);
		const bytes = await archiveOf(sampleEntries(sampleFiles().set("manifest.json", manifest)));

		await refusal(() => readArchive(bytes), "invalid_manifest");
	});
});

describe("readArchive: messages stay short", () => {
	it("cuts a very long name", async () => {
		const bytes = await archiveOf([...sampleEntries(), { name: `${"c".repeat(100_000)}.mjs` }]);

		const refused = await refusal(() => readArchive(bytes), "unexpected_file");

		expect(refused.message.length).toBeLessThan(400);
	});
});
