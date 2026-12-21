/**
 * The names a checker part's `envName` must keep clear of (ADR-015). Core
 * reads every `CHECKER_<envName>_<KEY>` variable for a checker part, so two
 * names clash when they are the same or one is the other followed by an
 * underscore and more words: `SHORT` would read `CHECKER_SHORT_EXTRA_URL`,
 * which belongs to `SHORT_EXTRA`.
 */

/**
 * The checker variables core and the compose stack set for themselves, by
 * what follows `CHECKER_`: core's time limit, and the compose stack's
 * backend choice, proxy queue limits, preview pool size and test ports. No
 * checker part's `envName` may read one of them.
 */
export const RESERVED_CHECKER_VARIABLES: readonly string[] = Object.freeze([
	"TIMEOUT_MS",
	"BACKEND",
	"FUNCTION_TIMEOUT_SECONDS",
	"QUEUE_TIMEOUT",
	"TEST_PORT",
	"PREVIEW_QUEUE_TIMEOUT",
	"PREVIEW_REPLICAS",
	"PREVIEW_TEST_PORT",
]);

/** Whether `name` is `prefix`, or `prefix` followed by an underscore and more. */
function isWithin(name: string, prefix: string): boolean {
	return name === prefix || name.startsWith(`${prefix}_`);
}

/** Whether two checker names would read some of the same variables. */
export function checkerNamesClash(first: string, second: string): boolean {
	return isWithin(first, second) || isWithin(second, first);
}

/** The reserved variable, by what follows `CHECKER_`, that a checker part with this `envName` would read, if any. */
export function reservedVariableReadBy(envName: string): string | undefined {
	return RESERVED_CHECKER_VARIABLES.find((variable) => isWithin(variable, envName));
}
