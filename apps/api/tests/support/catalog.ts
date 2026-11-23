import { pgSchema, text } from "drizzle-orm/pg-core";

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
});
