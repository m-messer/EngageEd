import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { REPOSITORY_ROOT, VALKEY_DATABASES } from "../support/valkey-databases";

// F15, slice checker-settings, review finding 3: live specs run in parallel,
// in every workspace, against one test Valkey. Two on one logical database
// consume each other's jobs and flush each other's keys, so each that picks
// a database takes its own from the one list.

/** Valkey has databases 0 to 15 unless configured otherwise; 0 is the one every unlisted spec shares. */
const HIGHEST_DATABASE = 15;

/** The folders that hold workspaces' tests, from the repository's root. */
const TEST_FOLDERS = ["apps", "packages", "plugins"].flatMap((parent) =>
	readdirSync(join(REPOSITORY_ROOT, parent), { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => `${parent}/${entry.name}/tests`),
);

/** Every spec file of every workspace and of the end-to-end suite, by its path from the repository's root. */
function specFiles(): string[] {
	return [...TEST_FOLDERS, "e2e"]
		.filter((folder) => existsSync(join(REPOSITORY_ROOT, folder)))
		.flatMap((folder) =>
			readdirSync(join(REPOSITORY_ROOT, folder), { recursive: true, encoding: "utf8" })
				.filter((name) => name.endsWith(".spec.ts") && !name.split("/").includes("node_modules"))
				.map((name) => `${folder}/${name}`),
		);
}

const CHOOSES_ITS_OWN = "valkeyDatabaseOf(import.meta.filename)";
const THIS_SPEC = relative(REPOSITORY_ROOT, import.meta.filename).split(sep).join("/");

describe("the live specs' Valkey databases", () => {
	const listed = Object.entries(VALKEY_DATABASES as Readonly<Record<string, number>>);

	it("gives no two specs the same database", () => {
		const specsByDatabase = new Map<number, string[]>();
		for (const [spec, database] of listed) {
			specsByDatabase.set(database, [...(specsByDatabase.get(database) ?? []), spec]);
		}

		const shared = [...specsByDatabase].filter(([, specs]) => specs.length > 1);

		expect(shared, "databases given to more than one spec").toEqual([]);
	});

	it("gives each a database other than the shared 0, among those Valkey has", () => {
		for (const [spec, database] of listed) {
			expect(Number.isInteger(database) && database >= 1 && database <= HIGHEST_DATABASE, spec).toBe(true);
		}
	});

	it("lists only specs that exist and take their database from the list", () => {
		for (const [spec] of listed) {
			expect(existsSync(join(REPOSITORY_ROOT, spec)), spec).toBe(true);
			expect(readFileSync(join(REPOSITORY_ROOT, spec), "utf8"), spec).toContain(CHOOSES_ITS_OWN);
		}
	});

	it("leaves no spec in any workspace choosing a database by itself", () => {
		const choosingAlone = specFiles().filter((spec) => {
			// This file names what it looks for.
			if (spec === THIS_SPEC) {
				return false;
			}
			const text = readFileSync(join(REPOSITORY_ROOT, spec), "utf8");
			const choosesOne = text.includes('pathname = "/') || text.includes("valkeyDatabase(");
			return choosesOne && (text.includes('pathname = "/') || !text.includes(CHOOSES_ITS_OWN));
		});

		expect(choosingAlone).toEqual([]);
	});
});
