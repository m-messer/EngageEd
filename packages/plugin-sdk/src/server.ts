import type { Checker, CheckRequest } from "@engageed/checkers";
import type { z } from "zod";
import type { PluginTypes, QuestionPlugin } from "./plugin.js";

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
 * `Settings` are what its checker takes beside the answers, such as STACK's
 * answer test; `Options` are its configuration.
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
