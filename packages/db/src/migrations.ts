import { fileURLToPath } from "node:url";

/**
 * The SQL migrations drizzle-kit generates from schema.ts, with their
 * journal and snapshots in meta/. The same path from src/ and from dist/,
 * since both sit beside the drizzle folder. Migrations are generated, never
 * written or edited by hand, and one that has been applied never changes.
 */
export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));
