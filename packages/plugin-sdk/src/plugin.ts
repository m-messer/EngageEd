import type { AnswerEvaluation, AnswerGroup, FeedbackVerdict, ResponseEntry } from "@engageed/shared";
import type { z } from "zod";
import type { PluginManifest } from "./manifest.js";

/**
 * The plugin contract, version 1 (ADR-015). A question type is a plugin: a
 * manifest and up to four parts. Every part is data and pure functions over
 * data; a plugin never touches the database, Valkey, a request or the
 * configuration, so ownership, tokens and question versions stay in core.
 *
 * - The shared part (here) runs everywhere: its schemas, its summariser and
 *   feedbacker, and the upgrade steps of its stored content.
 * - The server part (`./server`) runs in the API and the worker.
 * - The checker part (`./server`) is optional, for a type whose answers a
 *   checker judges (ADR-012).
 * - The web part (`./web`) runs in the browser.
 *
 * Inside a plugin everything is typed by its `PluginTypes`. Core sees every
 * plugin through `QuestionPlugin` with the defaults, as `unknown`, and gets
 * typed values only by parsing with the plugin's own schemas.
 */
export interface PluginTypes {
	/** The question's stored `content`. */
	Content: unknown;
	/** The `content` an instructor sends, as the input schema parses it. */
	ContentInput: unknown;
	/** The `content` a student sees: never anything that says which answers are correct. */
	StudentContent: unknown;
	/** A student's answer, without its `type`, which core adds and checks. */
	Answer: unknown;
	/** The type's tally of its answers, without `type` and the fields every result has. */
	Results: unknown;
	/** What the type shows one student once the answer is revealed, without `type`, the verdict and the explanation. */
	Feedback: unknown;
}

/** One stored content's step to the next content version: given content of version n, it gives content of version n + 1. */
export type ContentUpgrade = (content: unknown) => unknown;

/** The shared part of a plugin: everything both the server and the browser need. */
export interface SharedPart<Types extends PluginTypes = PluginTypes> {
	/**
	 * The type's schemas. Core puts each beside the fields every question,
	 * answer, result or feedback has, so a plugin's schemas hold only what is
	 * its own. Each parses data from outside (a request, the database, a
	 * push) and must refuse what its type cannot use.
	 */
	schemas: {
		content: z.ZodType<Types["Content"]>;
		contentInput: z.ZodType<Types["ContentInput"]>;
		studentContent: z.ZodType<Types["StudentContent"]>;
		answer: z.ZodType<Types["Answer"]>;
		results: z.ZodType<Types["Results"]>;
		feedback: z.ZodType<Types["Feedback"]>;
	};
	/**
	 * The version of the stored content these schemas describe, from 1. Each
	 * stored question keeps the version it was written with; core upgrades
	 * older content on read with `upgrades` and never rewrites a stored
	 * question version (ADR-010).
	 */
	contentVersion: number;
	/**
	 * One step for each content version below `contentVersion`, keyed by the
	 * version it upgrades from: `{ 1: …, 2: … }` for version 3. Pure.
	 */
	upgrades?: Readonly<Record<number, ContentUpgrade>>;
	/**
	 * Tallies the answers to one question in one session. Each entry is a
	 * stored answer of this type with its stored check (ADR-013), null when
	 * it has not been checked or the type has no checker; `groups` are the
	 * question's answer groups, empty for a type without a checker. Pure, so
	 * the worker's push and the API's read agree.
	 */
	summarise(
		content: Types["Content"],
		entries: readonly ResponseEntry<Types["Answer"]>[],
		groups: readonly AnswerGroup[],
	): Types["Results"];
	/**
	 * One student's feedback once the answer is revealed (ADR-011): the
	 * verdict, which every type gives in the same words, and what the type
	 * shows of the right answer. `answer` is null when they sent none. Pure.
	 */
	feedbackFor(
		content: Types["Content"],
		answer: Types["Answer"] | null,
		evaluation: AnswerEvaluation | null,
		groups: readonly AnswerGroup[],
	): { verdict: FeedbackVerdict; feedback: Types["Feedback"] };
	/**
	 * Set, and only ever to true, by a type whose questions collect audience
	 * questions instead of answers (F18, contract version 1.1.0). A question
	 * of such a type is a Q&A slot: while it is on screen and open, students
	 * ask the instructor questions instead of answering it, core stores them
	 * against the slot, and answers to it are refused. Left out, the type
	 * collects answers as before.
	 */
	audienceQuestions?: true;
}

/**
 * A plugin as every runtime sees it: its manifest, its question type and its
 * shared part. `type` is the manifest's id.
 */
export interface QuestionPlugin<Types extends PluginTypes = PluginTypes> {
	manifest: PluginManifest;
	type: string;
	shared: SharedPart<Types>;
}

/**
 * Declares a plugin's manifest and shared part, typed by its own types.
 * Returns it unchanged.
 */
export function defineQuestionPlugin<Types extends PluginTypes>(plugin: QuestionPlugin<Types>): QuestionPlugin<Types> {
	return plugin;
}
