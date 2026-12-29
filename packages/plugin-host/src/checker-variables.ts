import type { CheckedPart, CheckerConfigByType, ServerRegistry } from "@engageed/plugin-sdk/server";

/*
 * The settings of plugins' checkers, from the CHECKER_<envName>_* variables a
 * process starts with (ADR-015). The API and the worker share these, so both
 * give a plugin the same settings.
 */

/** Every CHECKER_* variable that is set, by its whole name. An empty one counts as unset. */
export function readCheckerVariables(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(env).filter(
			(entry): entry is [string, string] => entry[0].startsWith("CHECKER_") && entry[1] !== undefined && entry[1] !== "",
		),
	);
}

/** The variables of the checker with this envName that are set, keyed by what follows its prefix. */
function checkerVariablesOf(envName: string, variables: Readonly<Record<string, string | undefined>>): Record<string, string> {
	const prefix = `CHECKER_${envName}_`;
	const own: Record<string, string> = {};
	for (const [name, value] of Object.entries(variables)) {
		if (name.startsWith(prefix) && name.length > prefix.length && value !== undefined) {
			own[name.slice(prefix.length)] = value;
		}
	}
	return own;
}

/**
 * Each checked plugin's variables among `present`, by its type, and the
 * names of those its options refuse. Only the registry's plugins' variables
 * are read. The reading is unambiguous because the registry refuses an
 * envName that would read one of the SDK's RESERVED_CHECKER_VARIABLES or
 * share variables with another plugin's, so no variable here belongs to core
 * or to two plugins; the API's config.checker-names.spec.ts holds the two
 * together.
 */
export function readCheckerConfig(
	registry: ServerRegistry,
	present: Readonly<Record<string, string | undefined>>,
): { checkerConfigByType: Record<string, Record<string, string>>; invalid: string[] } {
	const checkerConfigByType: Record<string, Record<string, string>> = {};
	const invalid: string[] = [];
	for (const plugin of registry.plugins) {
		const checked: CheckedPart | undefined = plugin.checked;
		if (checked === undefined) {
			continue;
		}
		const prefix = `CHECKER_${checked.envName}_`;
		const own = checkerVariablesOf(checked.envName, present);
		const parsed = checked.options.safeParse(own);
		if (!parsed.success) {
			for (const issue of parsed.error.issues) {
				const key = issue.path[0];
				invalid.push(typeof key === "string" ? `${prefix}${key}` : `${prefix}*`);
			}
		}
		checkerConfigByType[plugin.type] = own;
	}
	return { checkerConfigByType, invalid };
}

/** The checker settings a process read when it started. */
export interface CheckerSettings {
	/** The settings of each plugin the configuration was read for, by its type. */
	checkerConfigByType: CheckerConfigByType;
	/** Every CHECKER_* variable, by its whole name. */
	checkerVariables: Readonly<Record<string, string>>;
}

/** Settings stored with installed plugins (ADR-016), each plugin's by its type. */
export type StoredCheckerSettings = Readonly<Record<string, Readonly<Record<string, string>>>>;

/**
 * Each checked plugin's settings, key by key: its own among the variables
 * read at boot, which a plugin installed since was not there to claim
 * (ADR-016), under those configured for its type, under those stored with it
 * by the plugins command.
 */
export function checkerConfigFor(
	registry: ServerRegistry,
	{ checkerConfigByType, checkerVariables }: CheckerSettings,
	storedByType: StoredCheckerSettings = {},
): CheckerConfigByType {
	return Object.fromEntries(
		registry.plugins.flatMap(({ type, checked }) =>
			checked === undefined
				? []
				: [
						[
							type,
							{
								...checkerVariablesOf(checked.envName, checkerVariables),
								...checkerConfigByType[type],
								...(Object.hasOwn(storedByType, type) ? storedByType[type] : {}),
							},
						],
					],
		),
	);
}
