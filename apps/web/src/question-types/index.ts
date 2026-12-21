/**
 * question-types/index.ts
 *
 * The web app's question-type registry (ADR-015), built from the installed
 * plugins' web entries. The question list, the editor shell, the student's
 * question and the results shell look a type up here and never name one. A
 * type's components come only from its web part's `load()`, which runs at
 * most once per page: when a question of the type first shows, or ahead of
 * time when a student joins (`preloadQuestionTypes`). To add a type: write
 * `./<type>/` with `defineWebPlugin` and add it to `INSTALLED` below.
 */

import type { PluginTypes } from "@engageed/plugin-sdk";
import type { InstructorComponents, StudentComponents, WebQuestionPlugin } from "@engageed/plugin-sdk/web";
import { preloadHostKit } from "@/content/preload";
import { reactive, shallowReactive, watch } from "vue";
import { mathsExpression } from "./maths-expression";
import { mcq } from "./mcq";
import { stack } from "./stack";

/**
 * A plugin's types as the registry sees them: unknown, except that an answer
 * is an object, which the shells add the answer's `type` beside.
 */
export interface RegisteredTypes extends PluginTypes {
	Answer: Record<string, unknown>;
}

/** A registered plugin, its types erased. */
export type RegisteredQuestionType = WebQuestionPlugin<RegisteredTypes>;

/** The installed types, in the order instructors are offered them. */
const INSTALLED: readonly RegisteredQuestionType[] = [
	mcq,
	mathsExpression,
	stack,
];

const registry = new Map<string, RegisteredQuestionType>(INSTALLED.map((plugin) => [plugin.type, plugin]));

/** The web plugin for a `type`, or `undefined` for one this app does not have. */
export function questionType(type: string): RegisteredQuestionType | undefined {
	return registry.get(type);
}

/** Every registered type, in registration order. */
export function questionTypes(): RegisteredQuestionType[] {
	return [...registry.values()];
}

/**
 * Adds a type at runtime and returns a function that removes it again. The
 * installed types are registered above; this exists so tests can prove the
 * shells work with a type they have never seen. The registry sees every
 * plugin with its types erased, as it only hands a plugin's own values back
 * to it.
 */
export function registerQuestionType<Types extends PluginTypes, Draft>(plugin: WebQuestionPlugin<Types, Draft>): () => void {
	const erased = plugin as unknown as RegisteredQuestionType;
	registry.set(erased.type, erased);
	return () => {
		if (registry.get(erased.type) === erased) {
			registry.delete(erased.type);
		}
	};
}

/** A type's components: the student's and the instructor's, loaded together. */
export type QuestionTypeComponents = StudentComponents & InstructorComponents;

/** Each plugin's loaders, called at most once, while it is pending or once it has succeeded. */
const loads = new Map<RegisteredQuestionType, Promise<QuestionTypeComponents>>();

/** Each plugin's components once they have loaded, read by the shells as they render. */
const loaded = shallowReactive(new Map<RegisteredQuestionType, QuestionTypeComponents>());

/**
 * Loads a type's components once, however many shells and preloads ask at
 * the same time. A failed load is forgotten, so a later view tries again.
 */
function loadComponents(plugin: RegisteredQuestionType): Promise<QuestionTypeComponents> {
	let loading = loads.get(plugin);
	if (!loading) {
		const attempt = Promise.all([plugin.web.loadStudentComponents(), plugin.web.loadInstructorComponents()]).then(([student, instructor]) => {
			const components = { ...student, ...instructor };
			loaded.set(plugin, components);
			return components;
		});
		loads.set(plugin, attempt);
		attempt.catch(() => {
			if (loads.get(plugin) === attempt) {
				loads.delete(plugin);
			}
		});
		loading = attempt;
	}
	return loading;
}

/**
 * Loads every registered type's components, and the host kit's code they
 * use, so a student's page fetches nothing while a question opens. The kit
 * never fails this; a type that fails to load rejects it.
 */
export async function preloadQuestionTypes(): Promise<void> {
	await Promise.all([preloadHostKit(), ...questionTypes().map((plugin) => loadComponents(plugin))]);
}

/**
 * For a shell: loads the components of the types `types` gives, as they
 * change, and says for each whether they have loaded or failed to.
 * `componentsOf` is undefined for a type that is still loading, has failed
 * or is not installed.
 */
export function useQuestionTypeComponents(types: () => readonly string[]) {
	const failed = reactive(new Set<string>());

	watch(() => [...new Set(types())], (current) => {
		for (const type of current) {
			const plugin = registry.get(type);
			if (!plugin || loaded.has(plugin)) {
				continue;
			}
			failed.delete(type);
			loadComponents(plugin).catch(() => {
				if (registry.get(type) === plugin) {
					failed.add(type);
				}
			});
		}
	}, { immediate: true });

	return {
		componentsOf(type: string): QuestionTypeComponents | undefined {
			const plugin = registry.get(type);
			return plugin ? loaded.get(plugin) : undefined;
		},
		failedToLoad(type: string): boolean {
			return failed.has(type);
		},
	};
}
