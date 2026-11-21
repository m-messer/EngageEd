import { collections, participants, questions, responses, sessions, users } from "./schema.js";

export * from "./schema.js";
export * from "./timestamps.js";

/** The tables, for drizzle(pool, { schema }). */
export const schema = { users, collections, questions, sessions, participants, responses };
