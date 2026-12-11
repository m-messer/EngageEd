import type { AnswerEvaluation, AnswerGroup, FeedbackVerdict, ResponseEntry } from "@engageed/shared";
import type { z } from "zod";
import type { ContentUpgrade, QuestionPlugin } from "./plugin.js";
import { checkPlugins, isRecord, ownProperty } from "./registry-checks.js";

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

const UNAVAILABLE = Object.freeze({ status: "unavailable" as const });

function invalid(issues: string[]): { status: "invalid"; issues: string[] } {
	return { status: "invalid", issues };
}

/** Parses with one of a plugin's schemas, giving the schema's own messages when it refuses, and never throwing. */
function parseWith(schema: z.ZodType<unknown>, value: unknown): RegistryLookup<unknown> {
	try {
		const result = schema.safeParse(value);
		if (result.success) {
			return { status: "ok", value: result.data };
		}
		return invalid(result.error.issues.map((issue) => issue.message));
	} catch {
		return invalid(["The question type's schema failed while reading this data."]);
	}
}

/** A typed value's own fields, without its `type`, as a plugin's schemas and functions take them. Copies, never mutates. */
function withoutType(value: Typed): Record<string, unknown> {
	const { type: _type, ...fields } = value;
	return fields;
}

/** Whether a value is an answer, result or feedback of the given type. */
function isOfType(value: unknown, type: string): value is Typed {
	return ownProperty(value, "type") === type;
}

/** One installed plugin and what the boot checks found out about it. */
interface Installed<Plugin extends QuestionPlugin> {
	plugin: Plugin;
	id: string;
	upgrades: readonly ContentUpgrade[];
	checked: boolean;
}

/**
 * Checks the plugins and builds their registry. Throws
 * `PluginRegistryError`, naming the plugin, when one cannot be installed, so
 * a process refuses to start with a malformed plugin.
 */
export function createQuestionRegistry<Plugin extends QuestionPlugin>(plugins: readonly Plugin[]): QuestionRegistry<Plugin> {
	// A copy, so a later change to the caller's list does not reach the snapshot.
	const installedPlugins = Object.freeze([...plugins]);
	const checks = checkPlugins(installedPlugins);
	// A map rather than an object, so a prototype key such as "constructor" is never a type.
	const byType = new Map<string, Installed<Plugin>>();
	installedPlugins.forEach((plugin, index) => {
		byType.set(plugin.type, {
			plugin,
			id: checks[index].id,
			upgrades: checks[index].upgrades,
			checked: ownProperty(plugin, "checked") !== undefined,
		});
	});

	function readContent(type: string, contentVersion: number, content: unknown): RegistryLookup<unknown> {
		const installed = byType.get(type);
		if (installed === undefined) {
			return UNAVAILABLE;
		}
		const currentVersion = installed.plugin.shared.contentVersion;
		if (!Number.isInteger(contentVersion) || contentVersion < 1 || contentVersion > currentVersion) {
			return invalid([
				`This content was stored at version ${contentVersion}, but the plugin ${installed.id} reads versions 1 to ${currentVersion}.`,
			]);
		}
		let upgraded = content;
		if (contentVersion < currentVersion) {
			try {
				// A copy, so an upgrade step that changes what it is given cannot change the stored content.
				upgraded = structuredClone(content);
				for (let version = contentVersion; version < currentVersion; version += 1) {
					upgraded = installed.upgrades[version](upgraded);
				}
			} catch {
				return invalid([
					`The plugin ${installed.id} could not upgrade this content from version ${contentVersion} to version ${currentVersion}.`,
				]);
			}
		}
		return parseWith(installed.plugin.shared.schemas.content, upgraded);
	}

	function parseContentInput(type: string, content: unknown): RegistryLookup<unknown> {
		const installed = byType.get(type);
		if (installed === undefined) {
			return UNAVAILABLE;
		}
		return parseWith(installed.plugin.shared.schemas.contentInput, content);
	}

	function parseAnswer(answer: unknown): RegistryLookup<Typed> {
		if (!isRecord(answer)) {
			return invalid(["An answer must be an object with a type."]);
		}
		const type = ownProperty(answer, "type");
		if (typeof type !== "string") {
			return invalid(["An answer must name its question type."]);
		}
		const installed = byType.get(type);
		if (installed === undefined) {
			return UNAVAILABLE;
		}
		const parsed = parseWith(installed.plugin.shared.schemas.answer, withoutType(answer as Typed));
		if (parsed.status !== "ok") {
			return parsed;
		}
		return { status: "ok", value: { ...(parsed.value as Record<string, unknown>), type } };
	}

	function summarise(
		question: { type: string; content: unknown },
		entries: readonly ResponseEntry<Typed>[],
		groups: readonly AnswerGroup[],
	): RegistryLookup<Typed & { responseCount: number }> {
		const installed = byType.get(question.type);
		if (installed === undefined) {
			return UNAVAILABLE;
		}
		const ownEntries = entries
			.filter((entry) => isOfType(entry.answer, question.type))
			.map((entry) => ({ answer: withoutType(entry.answer), evaluation: entry.evaluation }));
		const results = installed.plugin.shared.summarise(question.content, ownEntries, groups);
		return {
			status: "ok",
			value: { ...(results as Record<string, unknown>), type: question.type, responseCount: ownEntries.length },
		};
	}

	function feedbackFor(
		question: { type: string; content: unknown },
		answer: Typed | null,
		evaluation: AnswerEvaluation | null,
		groups: readonly AnswerGroup[],
	): RegistryLookup<Typed & { verdict: FeedbackVerdict }> {
		const installed = byType.get(question.type);
		if (installed === undefined) {
			return UNAVAILABLE;
		}
		const ownAnswer = isOfType(answer, question.type) ? withoutType(answer) : null;
		const { verdict, feedback } = installed.plugin.shared.feedbackFor(question.content, ownAnswer, evaluation, groups);
		return {
			status: "ok",
			value: { ...(feedback as Record<string, unknown>), type: question.type, verdict },
		};
	}

	return Object.freeze({
		plugins: installedPlugins,
		plugin: (type: string) => byType.get(type)?.plugin,
		isChecked: (type: string) => byType.get(type)?.checked ?? false,
		readContent,
		parseContentInput,
		parseAnswer,
		summarise,
		feedbackFor,
	});
}
