import type { Checker, CheckRequest } from "@engageed/checkers";
import type { z } from "zod";
import { PluginRegistryError } from "./errors.js";
import type { PluginTypes, QuestionPlugin } from "./plugin.js";
import { createQuestionRegistry, type QuestionRegistry } from "./registry.js";
import { ownProperty } from "./registry-checks.js";

export * from "./errors.js";
export { RESERVED_CHECKER_VARIABLES } from "./checker-names.js";

/**
 * The checker contract a checker part implements (ADR-012), re-exported so a
 * plugin imports only the SDK. These are core's own classes and types, not
 * copies: a plugin that throws `CheckerRejectedError` from here throws the
 * class the facade, the worker and the API test with `instanceof`.
 */
export {
	CheckerRejectedError,
	CheckerTimeoutError,
	CheckerUnavailableError,
	type Checker,
	type CheckerRejectedErrorOptions,
	type CheckRequest,
	type CheckResult,
	type PreviewResult,
} from "@engageed/checkers";

/** The server part of a plugin: what the API and the worker need beyond the shared part. All pure. */
export interface ServerPart<Types extends PluginTypes = PluginTypes> {
	/**
	 * The content to store for what the instructor sent. `previous` is the
	 * stored content when replacing a question, undefined when creating one.
	 * Anything that needs a stable identity (an option) gets a fresh id of the
	 * plugin's making on create; on replace a sent id keeps its item only if
	 * `previous` has it, and any other sent id throws `QuestionContentError`.
	 */
	toStoredContent(input: Types["ContentInput"], previous: Types["Content"] | undefined): Types["Content"];
	/** The stored content as a student sees it: never anything that says which answer is correct. */
	toStudentContent(content: Types["Content"]): Types["StudentContent"];
	/**
	 * Checks an answer, already parsed by the answer schema, against the
	 * question it answers. Throws `AnswerError` when it does not fit.
	 */
	validateAnswer(content: Types["Content"], answer: Types["Answer"]): void;
	/**
	 * The stored content with one more answer accepted as correct, for
	 * "accept this answer live" (Stage 5). Reserved in contract v1: core never
	 * calls it yet, and a plugin may leave it out.
	 */
	acceptAnswer?(content: Types["Content"], canonical: string): Types["Content"];
}

/** One answer of the instructor's that the checker must be able to read on save, and how to name it in a 400. */
export interface ReferenceToCheck {
	/** The answer as the checker takes it. */
	value: string;
	/** In lower case, as it reads in the middle of a sentence: "accepted answer 2". */
	name: string;
}

/**
 * Why core is building a checker: to judge stored answers and check an
 * instructor's references on save, or to read a student's answer back while
 * they type (ADR-014), which an install may send to a pool of its own.
 */
export type CheckerPurpose = "check" | "preview";

/**
 * The checker part of a plugin whose answers a checker judges (ADR-012).
 * `Settings` are what its checker takes beside the answers, such as which
 * answer test to apply; `Options` are its configuration.
 */
export interface CheckedPart<Types extends PluginTypes = PluginTypes, Settings = unknown, Options = unknown> {
	/**
	 * The upper-case name in the plugin's configuration variables: core reads
	 * every `CHECKER_<envName>_<KEY>` variable, once, and hands the plugin the
	 * `<KEY>`s and their values to parse with `options`.
	 */
	envName: string;
	/** Parses the plugin's configuration, keyed by `<KEY>` as above, filling defaults that work under the compose stack. */
	options: z.ZodType<Options>;
	/** Makes the checker adapter. Core puts it behind `CheckerFacade`, which owns the time limit and the error mapping. */
	createChecker(options: Options, purpose: CheckerPurpose): Checker<Settings>;
	/** The answers in what the instructor sent that the checker must read on save, in order, and the settings to read them with. */
	referencesToCheck(input: Types["ContentInput"]): { references: ReferenceToCheck[]; settings: Settings };
	/** The settings the checker reads a student's answer with while it is previewed, from the stored content on screen. */
	previewSettings(content: Types["Content"]): Settings;
	/** The check of one stored answer against the stored content it answers, for the worker's evaluate job (ADR-013). */
	toCheckRequest(content: Types["Content"], answer: Types["Answer"]): CheckRequest<Settings>;
}

/** A plugin as the API and the worker see it. A plugin with `checked` is a checked type. */
export interface ServerQuestionPlugin<Types extends PluginTypes = PluginTypes, Settings = unknown, Options = unknown>
	extends QuestionPlugin<Types> {
	server: ServerPart<Types>;
	checked?: CheckedPart<Types, Settings, Options>;
}

/** Declares a plugin's server entry, typed by its own types. Returns it unchanged. */
export function defineServerPlugin<Types extends PluginTypes, Settings = never, Options = never>(
	plugin: ServerQuestionPlugin<Types, Settings, Options>,
): ServerQuestionPlugin<Types, Settings, Options> {
	return plugin;
}

/** The registry the API and the worker dispatch every type-dependent step through: of server plugins. */
export type ServerRegistry = QuestionRegistry<ServerQuestionPlugin>;

/**
 * The registry of `plugins`, with the shared registry's boot checks and one
 * more for the server: every plugin has a server part of its own. The shared
 * registry cannot know it is on the server, so a plugin built only for the
 * web app passes it; here it throws `PluginRegistryError` naming the plugin,
 * so a missing part stops the API's or the worker's boot instead of failing
 * the first request or job that needs it.
 */
export function createServerRegistry(plugins: readonly ServerQuestionPlugin[]): ServerRegistry {
	const registry = createQuestionRegistry(plugins);
	for (const plugin of registry.plugins) {
		const server: unknown = ownProperty(plugin, "server");
		if (typeof server !== "object" || server === null) {
			const pluginId = plugin.manifest.id;
			throw new PluginRegistryError(
				`The question type plugin ${pluginId} cannot be installed on the server: it has no server part.`,
				pluginId,
			);
		}
	}
	return registry;
}

/**
 * Each checked plugin's configuration: for its type, the `<KEY>`s of its
 * `CHECKER_<envName>_<KEY>` variables and their values, as core read them.
 */
export type CheckerConfigByType = Readonly<Record<string, Readonly<Record<string, string>>>>;

/**
 * The adapters a `CheckerFacade` is built from, one per installed plugin
 * with a checker part, keyed by its type. Each plugin parses its own
 * configuration with its `options`, which fill the defaults for keys not
 * set, and makes its adapter for the purpose given. Every plugin's
 * configuration is parsed before any adapter is made, so a refusal makes
 * none. Throws `PluginRegistryError` naming the plugin and its variables
 * when its options refuse its configuration, never repeating a value, which
 * may be a secret.
 */
export function checkersFor(
	registry: QuestionRegistry<ServerQuestionPlugin>,
	configByType: CheckerConfigByType,
	purpose: CheckerPurpose,
): Record<string, Checker<unknown>> {
	const configured = registry.plugins.flatMap((plugin) => {
		const checked = ownProperty(plugin, "checked") as CheckedPart | undefined;
		if (checked === undefined) {
			return [];
		}
		const config = ownProperty(configByType, plugin.type) ?? {};
		return [{ type: plugin.type, checked, options: parseOptions(plugin, checked, config) }];
	});
	return Object.fromEntries(
		configured.map(({ type, checked, options }) => [type, checked.createChecker(options, purpose)]),
	);
}

/** A checked plugin's options, parsed from its configuration, or a `PluginRegistryError` naming the variables it refused. */
function parseOptions(plugin: ServerQuestionPlugin, checked: CheckedPart, config: unknown): unknown {
	const pluginId = plugin.manifest.id;
	let parsed: ReturnType<typeof checked.options.safeParse>;
	try {
		parsed = checked.options.safeParse(config);
	} catch {
		throw new PluginRegistryError(
			`The question type plugin ${pluginId} cannot be configured: its options failed while reading its CHECKER_${checked.envName}_* variables.`,
			pluginId,
		);
	}
	if (parsed.success) {
		return parsed.data;
	}
	const variables = [
		...new Set(
			parsed.error.issues.map((issue) => {
				const key = issue.path[0];
				return typeof key === "string" ? `CHECKER_${checked.envName}_${key}` : `CHECKER_${checked.envName}_*`;
			}),
		),
	];
	// Only the variables' names: a value, or a message that quotes it, may be a secret.
	throw new PluginRegistryError(
		`The question type plugin ${pluginId} cannot be configured: ${variables.join(", ")} ${variables.length === 1 ? "is" : "are"} not valid.`,
		pluginId,
	);
}
