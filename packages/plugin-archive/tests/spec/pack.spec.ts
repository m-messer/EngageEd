import { gunzipSync } from "node:zlib";
import { extract, type Header } from "tar-stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { packArchive } from "../../src/index.js";
import { bytesOf, sampleFiles, signatureFile } from "../support/archives.js";

function filesToPack(): Map<string, Uint8Array> {
	return new Map([...sampleFiles(), ["SIGNATURE", signatureFile()]]);
}

/** The header of every entry in a packed archive, in the archive's order. */
async function headersOf(packed: Uint8Array): Promise<Header[]> {
	const tar = extract();
	tar.end(gunzipSync(packed));
	const headers: Header[] = [];
	for await (const entry of tar) {
		headers.push(entry.header);
		entry.resume();
	}
	return headers;
}

describe("packArchive: the same files give the same bytes", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("at another time", async () => {
		vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
		const first = await packArchive(filesToPack());
		vi.setSystemTime(new Date("2031-07-09T12:34:56Z"));
		const second = await packArchive(filesToPack());

		expect(Buffer.from(second).equals(first)).toBe(true);
	});

	it("whatever order they are given in", async () => {
		const first = await packArchive(filesToPack());
		const second = await packArchive(new Map([...filesToPack()].reverse()));

		expect(Buffer.from(second).equals(first)).toBe(true);
	});

	it("with no time in the gzip header", async () => {
		const packed = await packArchive(filesToPack());

		expect([...packed.subarray(4, 8)]).toEqual([0, 0, 0, 0]);
	});
});

describe("packArchive: entries", () => {
	it("are in name order by code unit, with a fixed time, owner and mode", async () => {
		const headers = await headersOf(await packArchive(filesToPack()));

		expect(headers.map((header) => header.name)).toEqual([
			"Answer-Bx12_z.mjs",
			"SIGNATURE",
			"manifest.json",
			"server.mjs",
			"web.css",
			"web.mjs",
		]);
		for (const header of headers) {
			expect(header).toMatchObject({ type: "file", mode: 0o644, uid: 0, gid: 0, uname: "", gname: "" });
			expect(header.mtime.getTime()).toBe(0);
		}
	});

	it("leave the files they were packed from as they were", async () => {
		const files = new Map([["web.mjs", bytesOf("export default 2;")]]);

		await packArchive(files);

		expect(files).toEqual(new Map([["web.mjs", bytesOf("export default 2;")]]));
	});
});
