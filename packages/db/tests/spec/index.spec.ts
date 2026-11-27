import { getTableName, is, Table } from "drizzle-orm";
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
