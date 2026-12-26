import { getTableColumns, getTableName, is, Table } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import * as db from "../../src/index.js";

// The API and the worker both read Postgres through this package, so each
// table and helper they use must be exported from its entry point.
describe("@engageed/db", () => {
	for (const [name, table] of [
		["users", "users"],
		["collections", "collections"],
		["questions", "questions"],
		["sessions", "sessions"],
		["participants", "participants"],
		["responses", "responses"],
		["answerGroups", "answer_groups"],
	] as const) {
		it(`exports the ${table} table as ${name}`, () => {
			expect(getTableName(db[name])).toBe(table);
		});
	}

	it("exports the timestamp helpers", () => {
		expect(db.touchUpdatedAt).toBeTypeOf("function");
		expect(db.onUpdateUpdatedAt).toBeTypeOf("function");
		expect(db.databaseNow).toBeTypeOf("function");
	});
});

// The apps pass `schema` to drizzle(). A CommonJS `import * as` of this ES
// module adds a `default` key holding the module namespace, which has no
// prototype and makes drizzle() throw, so the apps import this object instead.
describe("schema", () => {
	it("holds every table and nothing else", () => {
		expect(Object.keys(db.schema).sort()).toEqual([
			"answerGroups",
			"collections",
			"participants",
			"questionVersions",
			"questions",
			"responses",
			"sessionQuestions",
			"sessions",
			"users",
		]);
		for (const table of Object.values(db.schema)) {
			expect(is(table, Table)).toBe(true);
		}
	});
});

// ADR-015 opens the checker contract: an answer group holds the answer that
// started it in the type's own notation, `canonical`, which drizzle-kit
// renames `latex` to (F14, slice checker-contract, K4).
describe("answerGroups", () => {
	it("holds each group's answer as canonical, a text column that is never null", () => {
		const columns = getTableColumns(db.answerGroups) as Record<string, { name: string; columnType: string; notNull: boolean }>;

		expect(columns.canonical, "answerGroups.canonical").toBeDefined();
		expect(columns.canonical).toMatchObject({ name: "canonical", columnType: "PgText", notNull: true });
	});

	it("has no latex column left", () => {
		const columns = getTableColumns(db.answerGroups) as Record<string, { name: string }>;

		expect(Object.keys(columns)).not.toContain("latex");
		expect(Object.values(columns).map((column) => column.name)).not.toContain("latex");
	});
});
