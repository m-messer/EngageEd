import type { AnswerEvaluation, AnswerGroup, FeedbackVerdict, ResponseEntry } from "@engageed/shared";
import type { QuestionPlugin } from "./plugin.js";

/**
 * What a registry lookup gives for one type: the value, or why there is
 * none. `unavailable` means no installed plugin has that type, so a question
 * stored under it can be listed but not edited, opened or answered;
 * `invalid` means the type's plugin refused the data.
 */
export type RegistryLookup<Value> =
	| { status: "ok"; value: Value }
	| { status: "unavailable" }
	| { status: "invalid"; issues: string[] };

/**
 * An answer, result or feedback on the wire: the type, beside the fields of
 * the type's own schema (an answer's, a result's or a feedback's are
 * objects, spread beside `type`).
 */
export type Typed = { type: string } & Record<string, unknown>;

/**
 * The plugins a process has installed, built once by
 * `createQuestionRegistry` and never changed: installing a plugin builds a
 * new registry (ADR-015). Everything outside a plugin that depends on a
 * question's type goes through one.
 */
export interface QuestionRegistry<Plugin extends QuestionPlugin = QuestionPlugin> {
	/** The installed plugins, in the configured order, which is the order instructors are offered them in. */
	readonly plugins: readonly Plugin[];
	/** The plugin for a question type, or undefined when none is installed. */
	plugin(type: string): Plugin | undefined;
	/** Whether answers of the type are judged by a checker (ADR-012). False for a type that is not installed. */
	isChecked(type: string): boolean;
	/**
	 * A stored question's content, upgraded from the content version it was
	 * stored with to the plugin's, then parsed with its content schema.
	 */
	readContent(type: string, contentVersion: number, content: unknown): RegistryLookup<unknown>;
	/** What an instructor sent as a question's content, parsed with the type's input schema. */
	parseContentInput(type: string, content: unknown): RegistryLookup<unknown>;
	/** A student's answer, parsed by the schema of the type it names. */
	parseAnswer(answer: unknown): RegistryLookup<Typed>;
	/**
	 * Tallies a question's answers with its type's summariser and counts them
	 * as `responseCount`. Entries whose answer is of another type are left
	 * out of both. The caller adds `sessionId`, `questionId` and `version`.
	 */
	summarise(
		question: { type: string; content: unknown },
		entries: readonly ResponseEntry<Typed>[],
		groups: readonly AnswerGroup[],
	): RegistryLookup<Typed & { responseCount: number }>;
	/**
	 * One student's feedback with its type's feedbacker. An answer of another
	 * type counts as none. The caller adds the explanation.
	 */
	feedbackFor(
		question: { type: string; content: unknown },
		answer: Typed | null,
		evaluation: AnswerEvaluation | null,
		groups: readonly AnswerGroup[],
	): RegistryLookup<Typed & { verdict: FeedbackVerdict }>;
}

/**
 * Checks the plugins and builds their registry. Throws
 * `PluginRegistryError`, naming the plugin, when one cannot be installed, so
 * a process refuses to start with a malformed plugin.
 */
export function createQuestionRegistry<Plugin extends QuestionPlugin>(plugins: readonly Plugin[]): QuestionRegistry<Plugin> {
	void plugins;
	throw new Error("createQuestionRegistry is not built yet.");
}
