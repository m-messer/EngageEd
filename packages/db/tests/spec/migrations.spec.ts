import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_FOLDER } from "../../src/index.js";

type Journal = { dialect: string; entries: { idx: number; tag: string; when: number }[] };

// The generated migrations live beside the schema they come from, and the
// API's migrator applies them from the folder this package exports, so the
// folder must hold drizzle-kit's journal and every migration it lists.
describe("MIGRATIONS_FOLDER", () => {
	const journal = (): Journal =>
		JSON.parse(readFileSync(path.join(MIGRATIONS_FOLDER, "meta", "_journal.json"), "utf8")) as Journal;

	it("is the drizzle folder of this package", () => {
		expect(MIGRATIONS_FOLDER).toBe(path.resolve(import.meta.dirname, "../../drizzle"));
	});

	it("holds a postgresql journal with the migrations in order", () => {
		const { dialect, entries } = journal();

		expect(dialect).toBe("postgresql");
		expect(entries.map((entry) => entry.idx)).toEqual(entries.map((_, index) => index));
		expect(entries[0]?.tag).toBe("0000_initial_schema");
	});

	it("holds every migration the journal lists, a snapshot of each, and no SQL it does not list", () => {
		const tags = journal().entries.map((entry) => entry.tag);
		const files = readdirSync(MIGRATIONS_FOLDER).filter((name) => name.endsWith(".sql"));
		const snapshots = readdirSync(path.join(MIGRATIONS_FOLDER, "meta")).filter((name) => name.endsWith("_snapshot.json"));

		expect(files.sort()).toEqual(tags.map((tag) => `${tag}.sql`).sort());
		expect(snapshots.sort()).toEqual(tags.map((tag) => `${tag.slice(0, 4)}_snapshot.json`).sort());
	});
});
