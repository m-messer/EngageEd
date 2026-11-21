import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

/**
 * The value an `updated_at` column takes when its row changes: the database's
 * clock, but always at least a millisecond past the old value, so it never
 * moves backwards (an app server's clock can be behind the database's) and
 * the change always shows in the millisecond ISO string sent to clients.
 */
function nextUpdatedAt(column: AnyPgColumn | ReturnType<typeof sql.identifier>): SQL {
	return sql`greatest(now(), ${column} + interval '1 millisecond')`;
}

/**
 * `updatedAt` for an UPDATE of any table with that column:
 *
 *   db.update(collections).set({ title, updatedAt: touchUpdatedAt(collections) })
 *
 * Every update of such a row must set `updated_at` this way and no other.
 * Updates made through Drizzle that leave `updatedAt` out get the same value
 * from the column's `$onUpdate` (see `updatedAt` in schema.ts), so the rule
 * matters for raw SQL, and for bumping a parent row whose child changed (F5:
 * a collection's `updatedAt` when its questions change):
 *
 *   db.update(collections).set({ updatedAt: touchUpdatedAt(collections) }).where(...)
 */
export function touchUpdatedAt(table: { updatedAt: AnyPgColumn }): SQL {
	return nextUpdatedAt(table.updatedAt);
}

/**
 * The `$onUpdate` value of every `updated_at` column. Unqualified, because a
 * column cannot reference its own table while it is being defined; in an
 * UPDATE's SET list it names the target row's column. (In an UPDATE ... FROM
 * another table with an `updated_at`, set it explicitly with `touchUpdatedAt`.)
 */
export function onUpdateUpdatedAt(): SQL {
	return nextUpdatedAt(sql.identifier("updated_at"));
}

/**
 * The database's clock, for a column set to the moment of a write (a
 * session's start or end), so every such time comes from the one clock that
 * `updated_at` uses rather than from whichever app server wrote the row.
 */
export function databaseNow(): SQL {
	return sql`now()`;
}
