import { defineConfig } from "drizzle-kit";

// `drizzle-kit generate` only reads the schema; the URL is used by commands
// that talk to a database (for example `drizzle-kit studio`).
export default defineConfig({
	dialect: "postgresql",
	schema: "../../packages/db/src/schema.ts",
	out: "./drizzle",
	dbCredentials: {
		url: process.env.DATABASE_URL ?? "postgres://engageed:engageed@localhost:5432/engageed",
	},
});
