import type { PreviewAnswerResponse } from "@engageed/shared";
import type { Component, InjectionKey } from "vue";
import { PluginRegistryError } from "./errors.js";
import type { PluginTypes, QuestionPlugin } from "./plugin.js";
import { createQuestionRegistry, type QuestionRegistry } from "./registry.js";
import { ownProperty } from "./registry-checks.js";

/**
 * The components a student's page shows for a question type (ADR-015). A
 * joined student's page preloads these for every installed type, and only
 * these. Props are as each documents.
 */
export interface StudentComponents {
	/** The student's answer to an open question. Props: `question`, `modelValue` (v-model), `disabled`; may emit `update:blocked`. */
	answer: Component;
	/** One student's feedback once the answer is revealed. Props: `question`, `answer`, `feedback`. */
	feedback: Component;
}

/**
 * The components an instructor's pages show for a question type (ADR-015),
 * which a student's page never fetches. Props are as each documents.
 */
export interface InstructorComponents {
	/** A stored question's content in the list, below its number and prompt. Props: `question`, `idPrefix`. */
	summary: Component;
	/** Edits a draft. Props: `modelValue` (v-model), `idPrefix`, `readonly`. */
	editor: Component;
	/**
	 * The class's results on the session page and the projector. Props:
	 * `question`, `results`, `idPrefix`, and two that are optional since
	 * contract 1.2.0 (ADR-017). `showCorrect`, absent meaning true: when false,
	 * nothing says which answer is correct, in text, to a screen reader or by
	 * style, and a type that groups what students typed draws no group that
	 * no student gave, correct or not, since its results may hold the
	 * accepted answers as groups of no answers (a type with fixed options
	 * still shows every option, which students already see). `groupLimit`, absent meaning every group: when given, a type that
	 * groups what students typed shows at most the smaller of it and the
	 * question's own number of groups, the largest first, folds the rest into
	 * Other and offers no field to change it; a type with fixed options
	 * ignores it. A plugin that honours both says so with its web part's
	 * `resultsHideCorrect`.
	 */
	results: Component;
}

/** The web part of a plugin: what the browser needs beyond the shared part. */
export interface WebPart<Types extends PluginTypes = PluginTypes, Draft = unknown> {
	/** A short name beside a question and in the "add" menu: "Multiple choice". */
	label: string;
	/** The name in running text, after "New …": "multiple-choice question". */
	noun: string;
	/** The draft for a new question: the type's part of the form, as plain data. */
	emptyDraft(): Draft;
	/** The draft for a stored question's content. */
	toDraft(content: Types["Content"]): Draft;
	/** The content to send for a draft, which the shell checks with the input schema first. */
	toContent(draft: Draft): unknown;
	/** The student's answer before they choose anything, when the type has one. */
	emptyAnswer?(): Types["Answer"];
	/** What to tell the instructor when saving fails because the type's checker is unavailable. */
	unavailableMessage?: string;
	/**
	 * Since contract 1.2.0 (ADR-017): true when the `results` component
	 * honours `showCorrect: false` and `groupLimit`, so the projector may draw
	 * its results before the answer is revealed. Left out, the projector shows
	 * a sentence in their place until then. A plugin that sets it requires
	 * `^1.2.0`; any value but true is refused.
	 */
	resultsHideCorrect?: true;
	/**
	 * Loads the student's components. The browser calls it at most once per
	 * page: ahead of time when a student joins, so nothing is fetched while a
	 * question opens, or when a question of the type first shows.
	 */
	loadStudentComponents(): Promise<StudentComponents>;
	/**
	 * Loads the instructor's components. The browser calls it at most once
	 * per page, when a question of the type first shows in the list, the
	 * editor or the session's results; a student's page never calls it.
	 */
	loadInstructorComponents(): Promise<InstructorComponents>;
}

/** A plugin as the browser sees it. */
export interface WebQuestionPlugin<Types extends PluginTypes = PluginTypes, Draft = unknown> extends QuestionPlugin<Types> {
	web: WebPart<Types, Draft>;
}

/** Declares a plugin's web entry, typed by its own types. Returns it unchanged. */
export function defineWebPlugin<Types extends PluginTypes, Draft>(plugin: WebQuestionPlugin<Types, Draft>): WebQuestionPlugin<Types, Draft> {
	return plugin;
}

/** The registry the web app looks every type up in: of web plugins. */
export type WebRegistry = QuestionRegistry<WebQuestionPlugin>;

/**
 * The registry of `plugins`, with the shared registry's boot checks and one
 * more for the browser: every plugin has a web part of its own. The shared
 * registry cannot know it is in the browser, so a plugin built only for the
 * server passes it; here it throws `PluginRegistryError` naming the plugin,
 * so a missing part stops the app's start instead of failing the first view
 * of one of its questions.
 */
export function createWebRegistry(plugins: readonly WebQuestionPlugin[]): WebRegistry {
	const registry = createQuestionRegistry(plugins);
	for (const plugin of registry.plugins) {
		const web: unknown = ownProperty(plugin, "web");
		if (typeof web !== "object" || web === null) {
			const pluginId = plugin.manifest.id;
			throw new PluginRegistryError(`The question type plugin ${pluginId} cannot be installed in the web app: it has no web part.`, pluginId);
		}
	}
	return registry;
}

/**
 * What the web app knows of a bundled plugin before its web part has loaded:
 * plain data, with no code behind it, so the "add" menu can list the type
 * ahead of the fetch.
 */
export interface WebPluginDescriptor {
	/** The plugin's type, which is its id. */
	type: string;
	/** The web part's `label`, as the "add" menu shows it. */
	label: string;
}

/** A bundled plugin as the web app holds it: its descriptor and the function that loads its web part. */
export interface BundledWebPlugin {
	descriptor: WebPluginDescriptor;
	/** Loads the plugin as the browser sees it. The app calls it when the type is first needed. */
	load(): Promise<WebQuestionPlugin>;
}

/**
 * Declares a bundled plugin's entry from its descriptor and its loader.
 * Returns the entry, frozen, without calling the loader.
 */
export function defineBundledWebPlugin(descriptor: WebPluginDescriptor, load: () => Promise<WebQuestionPlugin>): BundledWebPlugin {
	return Object.freeze({ descriptor, load });
}

/**
 * Loads a bundled plugin and holds it to its descriptor: its type and its web
 * part's label must be the ones the descriptor gave, and it must have a web
 * part. A plugin that does not throws `PluginRegistryError` naming the
 * descriptor's type, so a descriptor that has drifted from its plugin fails
 * where it can be seen. A loader that rejects rejects with its own error,
 * untouched.
 */
export async function loadBundledWebPlugin(entry: BundledWebPlugin): Promise<WebQuestionPlugin> {
	const { type, label } = entry.descriptor;
	const loaded: unknown = await entry.load();
	if (typeof loaded !== "object" || loaded === null) {
		throw new PluginRegistryError(`The question type plugin ${type} cannot be installed in the web app: its loader gave no plugin.`, type);
	}
	const plugin = loaded as WebQuestionPlugin;
	if (plugin.type !== type) {
		throw new PluginRegistryError(
			`The question type plugin ${type} cannot be installed in the web app: its descriptor names the type ${type}, but the plugin loaded has the type ${String(plugin.type)}.`,
			type,
		);
	}
	const web: unknown = ownProperty(plugin, "web");
	if (typeof web !== "object" || web === null) {
		throw new PluginRegistryError(`The question type plugin ${type} cannot be installed in the web app: it has no web part.`, type);
	}
	if (plugin.web.label !== label) {
		throw new PluginRegistryError(
			`The question type plugin ${type} cannot be installed in the web app: its descriptor's label is "${label}", but its web part's label is "${String(plugin.web.label)}".`,
			type,
		);
	}
	return plugin;
}

/**
 * Checks every bundled plugin as the web app's registry would, for a test to
 * run, since the app loads them one at a time. Refuses two entries with one
 * type before loading anything, loads every entry through
 * `loadBundledWebPlugin`, then resolves `createWebRegistry` of the plugins in
 * the entries' order, so the registry's own checks run too.
 */
export async function checkBundledWebPlugins(entries: readonly BundledWebPlugin[]): Promise<WebRegistry> {
	const seenTypes = new Set<string>();
	for (const entry of entries) {
		const { type } = entry.descriptor;
		if (seenTypes.has(type)) {
			throw new PluginRegistryError(`The question type plugin ${type} cannot be installed in the web app: more than one bundled entry has the type ${type}.`, type);
		}
		seenTypes.add(type);
	}
	const plugins = await Promise.all(entries.map((entry) => loadBundledWebPlugin(entry)));
	return createWebRegistry(plugins);
}

/** A Vuetify field rule: `true` when valid, otherwise the message to show. */
export type ValidationRule = (value: unknown) => true | string;

/**
 * What the app gives every plugin's components, so a plugin imports nothing
 * of the app's. Rendering question text and maths stays in the app's own
 * components, the only ones allowed `v-html` (ADR-005).
 */
export interface HostKit {
	components: {
		/** Markdown with KaTeX maths and Shiki code (ADR-005). Props: `source`, `inline`. */
		RichText: Component;
		/** A field's live preview through `RichText`. */
		RichTextPreview: Component;
		/** Typed maths, as LaTeX. Props: `latex`, `display`. */
		MathsLatex: Component;
		/** The maths input. Props: `modelValue` (v-model, LaTeX), `label`, `disabled`. */
		MathInput: Component;
		/** A maths answer with its parse preview (ADR-014). */
		MathsAnswer: Component;
		/** A maths answer's feedback with the accepted answers. */
		MathsAnswerFeedback: Component;
		/**
		 * Results grouped by equivalent answer (ADR-013). Props: `results`,
		 * `maxGroups`, `idPrefix`, and, since contract 1.2.0, the optional
		 * `showCorrect` and `groupLimit` a results component takes (ADR-017).
		 */
		GroupedResults: Component;
	};
	/** Turns a schema into a field rule, so a form checks exactly what the API checks. */
	zodRule(schema: { safeParse(value: unknown): unknown }): ValidationRule;
	/** Asks how the question's checker reads a student's answer (ADR-014). */
	previewAnswer(request: { questionId: string; latex: string }, signal?: AbortSignal): Promise<PreviewAnswerResponse>;
}

/** The key the app provides its `HostKit` under. */
export const HOST_KIT: InjectionKey<HostKit> = Symbol("engageed.hostKit");
