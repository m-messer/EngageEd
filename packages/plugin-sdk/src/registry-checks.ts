import { satisfies, validRange } from "semver";
import { PluginRegistryError } from "./errors.js";
import { FIRST_PARTY_TYPES, PLUGIN_API_VERSION, pluginIdSchema, pluginManifestSchema } from "./manifest.js";
import type { ContentUpgrade, QuestionPlugin } from "./plugin.js";

/**
 * The boot checks `createQuestionRegistry` runs before it builds anything
 * (ADR-015). Each refusal is a `PluginRegistryError` whose message is a
 * sentence for the operator naming the plugin, or its place in the list when
 * it has no usable id.
 */

/** A checker part's `envName`: upper-case words of letters and digits, joined by single underscores, starting with a letter. */
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;

/** Whether a value is an object that is not null and not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The value of an object's own property, never one inherited from its prototype. */
export function ownProperty(object: unknown, key: string): unknown {
	if (!isRecord(object) || !Object.hasOwn(object, key)) {
		return undefined;
	}
	return object[key];
}

/** The type a plugin with this id must have: its first-party type, or else its id. */
function expectedType(pluginId: string): string {
	const firstPartyType = ownProperty(FIRST_PARTY_TYPES, pluginId);
	return typeof firstPartyType === "string" ? firstPartyType : pluginId;
}

/** Refuses the plugin, naming it by its id. */
function refuse(pluginId: string, reason: string): never {
	throw new PluginRegistryError(`The question type plugin ${pluginId} cannot be installed: ${reason}`, pluginId);
}

/** Refuses a plugin that has no usable id, naming its place in the list, counted from 1. */
function refuseAtPosition(index: number, reason: string): never {
	throw new PluginRegistryError(`The question type plugin at position ${index + 1} in the list cannot be installed: ${reason}`);
}

/**
 * Checks a plugin's manifest and gives its id. A manifest that does not parse
 * is refused, naming the plugin by its id when that much of it is usable.
 */
function checkManifest(plugin: unknown, index: number): string {
	const manifest = ownProperty(plugin, "manifest");
	const parsed = pluginManifestSchema.safeParse(manifest);
	if (parsed.success) {
		return parsed.data.id;
	}
	const problems = parsed.error.issues
		.map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
		.join("; ");
	const reason = `its manifest does not parse (${problems}).`;
	const id = pluginIdSchema.safeParse(ownProperty(manifest, "id"));
	if (id.success) {
		refuse(id.data, reason);
	}
	refuseAtPosition(index, reason);
}

/** Refuses a plugin whose `requires` is not a range or leaves out the contract version this core implements. */
function checkRequires(pluginId: string, requires: string): void {
	if (validRange(requires) === null) {
		refuse(pluginId, `its manifest's requires, "${requires}", is not a semantic version range such as ^1.0.0.`);
	}
	if (!satisfies(PLUGIN_API_VERSION, requires)) {
		refuse(
			pluginId,
			`it needs plugin contract version ${requires}, but this EngageEd implements version ${PLUGIN_API_VERSION}.`,
		);
	}
}

/** Refuses a plugin whose type is not the one its id allows. */
function checkType(pluginId: string, type: unknown): void {
	const expected = expectedType(pluginId);
	if (type !== expected) {
		refuse(pluginId, `its question type must be "${expected}", not "${String(type)}".`);
	}
}

/**
 * Checks the shared part's content version and upgrade steps, and gives the
 * steps by the version each upgrades from.
 */
function checkContentVersions(pluginId: string, shared: unknown): ContentUpgrade[] {
	if (!isRecord(shared)) {
		refuse(pluginId, "it has no shared part.");
	}
	const contentVersion = shared.contentVersion;
	if (typeof contentVersion !== "number" || !Number.isInteger(contentVersion) || contentVersion < 1) {
		refuse(pluginId, `its content version must be a whole number from 1, not ${String(contentVersion)}.`);
	}
	const steps: ContentUpgrade[] = [];
	for (let version = 1; version < contentVersion; version += 1) {
		const step = ownProperty(shared.upgrades, String(version));
		if (typeof step !== "function") {
			refuse(
				pluginId,
				`its content is at version ${contentVersion}, but it has no upgrade step from version ${version} to ${version + 1}.`,
			);
		}
		steps[version] = step as ContentUpgrade;
	}
	return steps;
}

/** Refuses a checker part whose `envName` could not name configuration variables. */
function checkCheckerPart(pluginId: string, plugin: QuestionPlugin): void {
	const checked = ownProperty(plugin, "checked");
	if (checked === undefined) {
		return;
	}
	const envName = ownProperty(checked, "envName");
	if (typeof envName !== "string" || !ENV_NAME_PATTERN.test(envName)) {
		refuse(
			pluginId,
			`its checker part's envName, ${JSON.stringify(envName)}, must be upper snake case, such as MATHS_EXPRESSION.`,
		);
	}
}

/** What the boot checks found out about one plugin: its id and its upgrade steps, by the version each upgrades from. */
export interface CheckedPlugin {
	id: string;
	upgrades: readonly ContentUpgrade[];
}

/**
 * Checks every plugin, in order, and refuses the first that cannot be
 * installed. Gives what it found out about each, in the same order.
 */
export function checkPlugins(plugins: readonly QuestionPlugin[]): CheckedPlugin[] {
	const idsByType = new Map<string, string>();
	return plugins.map((plugin, index) => {
		if (!isRecord(plugin)) {
			refuseAtPosition(index, "it is not a plugin.");
		}
		const id = checkManifest(plugin, index);
		checkRequires(id, plugin.manifest.requires);
		checkType(id, plugin.type);
		const otherId = idsByType.get(plugin.type);
		if (otherId === id) {
			refuse(id, "it is in the list twice.");
		}
		if (otherId !== undefined) {
			refuse(id,`its question type, "${plugin.type}", is already provided by the plugin ${otherId}.`);
		}
		idsByType.set(plugin.type, id);
		const upgrades = checkContentVersions(id, plugin.shared);
		checkCheckerPart(id, plugin);
		return { id, upgrades };
	});
}
