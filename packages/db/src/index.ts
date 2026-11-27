import {
	answerGroups,
	collections,
	participants,
	questions,
	questionVersions,
	responses,
	sessionQuestions,
	sessions,
	users,
} from "./schema.js";

export * from "./migrations.js";
export * from "./schema.js";
export * from "./timestamps.js";

/** The tables, for drizzle(pool, { schema }). */
export const schema = {
	users,
	collections,
	questions,
	questionVersions,
	sessions,
	sessionQuestions,
	participants,
	responses,
	answerGroups,
};
