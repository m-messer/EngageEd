import { describe, expect, it } from "vitest";
import { PgDialect, getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { QA_PER_MINUTE_DEFAULT, QA_PER_MINUTE_MAX, QA_PER_MINUTE_MIN, QA_QUESTION_MAX_LENGTH } from "@engageed/shared";
import { audienceQuestions, sessions } from "@engageed/db";

// The database's Q&A limits (F18) are written out in the schema, since a
// check constraint cannot name a constant of shared's. These read them back
// through Drizzle's table config and hold them to shared's, so the two cannot
// drift apart unnoticed.

const dialect = new PgDialect();

/** The two bounds of the check constraint `name` on `table`, which must end "between <low> and <high>". */
function checkBounds(table: PgTable, name: string): { low: number; high: number } {
	const found = getTableConfig(table).checks.find((each) => each.name === name);
	if (!found) {
		throw new Error(`no check named ${name}`);
	}
	const { sql: text, params } = dialect.sqlToQuery(found.value);
	expect(params, name).toEqual([]);
	const [, range] = text.split(" between ");
	if (range === undefined) {
		throw new Error(`${name} is not a between check: ${text}`);
	}
	const [low, high] = range.split(" and ");
	return { low: Number(low), high: Number(high) };
}

describe("the Q&A limits the database holds", () => {
	it("keeps a session's questions a minute within shared's bounds, defaulting to shared's default", () => {
		expect(checkBounds(sessions, "sessions_qa_per_minute_range")).toEqual({ low: QA_PER_MINUTE_MIN, high: QA_PER_MINUTE_MAX });
		expect(sessions.qaPerMinute.default).toBe(QA_PER_MINUTE_DEFAULT);
	});

	it("keeps an audience question's text from one character to shared's longest", () => {
		expect(checkBounds(audienceQuestions, "audience_questions_text_length")).toEqual({ low: 1, high: QA_QUESTION_MAX_LENGTH });
	});
});
