/**
 * question-types/index.ts
 *
 * The web app's question-type registry (ADR-015), built from the installed
 * plugins' web entries. The question list, the editor shell, the student's
 * question and the results shell look a type up here and never name one. A
 * type's components come only from its web part's two loaders, each run at
 * most once per page: the student's (answer, feedback) when a question of
 * the type first shows to a student, or ahead of time when a student joins
 * (`preloadQuestionTypes`); the instructor's (summary, editor, results) when
 * one first shows in the list, the editor or the results. A student's page
 * never loads the instructor's. The bundled types are `WEB_PLUGINS` from
 * `@engageed/plugins/web`; the plugins installed while the app runs follow
 * them (ADR-016), read by `refreshInstalledPlugins`. The registry is
 * reactive, so the menu and the shells see a type as soon as it arrives.
 */

import type { PluginTypes } from "@engageed/plugin-sdk";
import { createWebRegistry, type InstructorComponents, type StudentComponents, type WebQuestionPlugin } from "@engageed/plugin-sdk/web";
import { preloadInstructorKitComponents } from "@/components/kitComponents";
import { preloadHostKit } from "@/content/preload";
import { WEB_PLUGINS } from "@engageed/plugins/web";
import { reactive, ref, shallowReactive, watch } from "vue";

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
const INSTALLED: readonly RegisteredQuestionType[] = WEB_PLUGINS.map(
	// Each plugin is typed by its own types; the registry only hands a plugin's own values back to it.
	(plugin) => plugin as unknown as RegisteredQuestionType,
);

/**
 * Built through the SDK's registry, whose boot checks (manifests, parts,
 * duplicate types) and refusal of a plugin with no web part stop the app's
 * start, naming the plugin, instead of failing the first view of a question.
 */
const registry = shallowReactive(new Map<string, RegisteredQuestionType>(createWebRegistry(INSTALLED).plugins.map((plugin) => [plugin.type, plugin as RegisteredQuestionType])));

/** `GET /api/plugins`, the installed list: public, as students never sign in. */
export const INSTALLED_PLUGINS_URL = "/api/plugins";

/** The installed plugins whose web code failed to load at the last read of the list, by id. */
const failedPlugins = shallowReactive(new Set<string>());
const readingList = ref(false);
/** The digest of the installed list this page holds, once it has read one. */
let heldDigest: string | undefined;
let reading: Promise<void> | undefined;

/**
 * Reads the installed list again and loads what is new, replaces what
 * changed and drops what is no longer listed. A call while a read is under
 * way shares it. It never rejects: a list it cannot read keeps the types it
 * has. The loading lives in its own module, which a page with nothing
 * installed still fetches but never needs at first load.
 */
export function refreshInstalledPlugins(): Promise<void> {
	if (!reading) {
		readingList.value = true;
		reading = import("./installed")
			.then(({ readInstalledPlugins }) => readInstalledPlugins(registry, failedPlugins))
			.then((digest) => {
				heldDigest = digest ?? heldDigest;
			}, () => undefined)
			.finally(() => {
				reading = undefined;
				readingList.value = false;
			});
	}
	return reading;
}

/** Whether the installed list is being read, so a type not registered yet may still arrive. */
export function readingInstalledPlugins(): boolean {
	return readingList.value;
}

/** Settles once a read of the installed list under way has finished, at once when none is. */
export async function installedPluginsRead(): Promise<void> {
	await reading;
}

/** Whether an installed plugin's web code failed to load at the last read of the list. */
export function installedPluginFailed(type: string): boolean {
	return failedPlugins.has(type);
}

/**
 * For a response carrying the installed list's `digest`: waits for a read
 * of the list under way, then reads it again when the digest is still not
 * the one this page holds, so the page has every type the response may name.
 */
export async function catchUpWithInstalledPlugins(digest: string): Promise<void> {
	await reading;
	if (digest !== heldDigest) {
		await refreshInstalledPlugins();
	}
}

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

/**
 * One role's components for every type: each plugin's loader for the role,
 * called at most once while it is pending or once it has succeeded, however
 * many shells and preloads ask at the same time, and what it gave once
 * loaded, which the shells read as they render. A failed load is forgotten,
 * so a later view tries again.
 */
function roleCache<Components>(loadFor: (plugin: RegisteredQuestionType) => Promise<Components>) {
	const loads = new Map<RegisteredQuestionType, Promise<Components>>();
	const loaded = shallowReactive(new Map<RegisteredQuestionType, Components>());

	function load(plugin: RegisteredQuestionType): Promise<Components> {
		const pending = loads.get(plugin);
		if (pending) {
			return pending;
		}
		const attempt = loadFor(plugin).then((components) => {
			loaded.set(plugin, components);
			return components;
		});
		loads.set(plugin, attempt);
		attempt.catch(() => {
			if (loads.get(plugin) === attempt) {
				loads.delete(plugin);
			}
		});
		return attempt;
	}

	/**
	 * For a shell: loads the components of the types `types` gives, as they
	 * change, and says for each whether they have loaded or failed to.
	 * `componentsOf` is undefined for a type that is still loading, has
	 * failed or is not installed.
	 */
	function use(types: () => readonly string[]) {
		const failed = reactive(new Set<string>());

		// The plugins too, so a type that arrives, or changes version, after a shell asked for it loads.
		watch(() => [...new Set(types())].map((type) => [type, registry.get(type)] as const), (current) => {
			for (const [type, plugin] of current) {
				if (!plugin || loaded.has(plugin)) {
					continue;
				}
				failed.delete(type);
				load(plugin).catch(() => {
					if (registry.get(type) === plugin) {
						failed.add(type);
					}
				});
			}
		}, { immediate: true });

		return {
			componentsOf(type: string): Components | undefined {
				const plugin = registry.get(type);
				return plugin ? loaded.get(plugin) : undefined;
			},
			failedToLoad(type: string): boolean {
				return failed.has(type);
			},
		};
	}

	return { load, use };
}

const studentCache = roleCache<StudentComponents>((plugin) => plugin.web.loadStudentComponents());
const instructorCache = roleCache<InstructorComponents>((plugin) => plugin.web.loadInstructorComponents());

/**
 * Loads every registered type's student components, and the host kit's code
 * they use, so a student's page fetches nothing while a question opens. It
 * never loads a type's instructor components. The kit never fails this; a
 * type that fails to load rejects it.
 */
export async function preloadQuestionTypes(): Promise<void> {
	await Promise.all([preloadHostKit(), ...questionTypes().map((plugin) => studentCache.load(plugin))]);
}

/**
 * Loads every registered type's instructor components, and the host kit's
 * components only they use. No page needs them ahead of time; the specs'
 * setup uses it so a spec that renders a type's instructor component finds
 * it whole at once, as a student's page finds its own.
 */
export async function preloadInstructorComponents(): Promise<void> {
	await Promise.all([preloadInstructorKitComponents(), ...questionTypes().map((plugin) => instructorCache.load(plugin))]);
}

/** For the student's question: the student components (answer, feedback) of the types `types` gives. */
export function useStudentComponents(types: () => readonly string[]) {
	return studentCache.use(types);
}

/** For the instructor's list, editor and results: the instructor components (summary, editor, results) of the types `types` gives. */
export function useInstructorComponents(types: () => readonly string[]) {
	return instructorCache.use(types);
}
