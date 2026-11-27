import { bigint, integer, pgSchema, text } from "drizzle-orm/pg-core";

/*
 * The parts of Postgres's information_schema the schema tests read, declared
 * as Drizzle tables so those checks are written with the query builder like
 * every other query. They describe views Postgres provides, not tables of
 * ours: nothing in the migrations creates or changes them, and drizzle-kit
 * never sees this file.
 */

const informationSchema = pgSchema("information_schema");

export const catalogTables = informationSchema.table("tables", {
	tableSchema: text("table_schema").notNull(),
	tableName: text("table_name").notNull(),
});

export const catalogColumns = informationSchema.table("columns", {
	tableSchema: text("table_schema").notNull(),
	tableName: text("table_name").notNull(),
	columnName: text("column_name").notNull(),
	dataType: text("data_type").notNull(),
	isNullable: text("is_nullable").notNull(),
	columnDefault: text("column_default"),
});

/*
 * The table in which Drizzle's migrator records each migration it applied:
 * the SHA-256 of its SQL and the journal's timestamp for it. The migrator
 * creates it in its own schema; nothing of ours writes to it.
 */
export const appliedMigrations = pgSchema("drizzle").table("__drizzle_migrations", {
	id: integer().notNull(),
	hash: text().notNull(),
	createdAt: bigint("created_at", { mode: "number" }),
});
