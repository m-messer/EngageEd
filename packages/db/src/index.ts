import {
	answerGroups,
	collections,
	participants,
	plugins,
	pluginVersions,
	questions,
	questionVersions,
	responses,
	sessionPresenters,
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
	sessionPresenters,
	responses,
	answerGroups,
	plugins,
	pluginVersions,
};
