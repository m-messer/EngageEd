import { satisfies, validRange } from "semver";
import { checkerNamesClash, reservedVariableReadBy } from "./checker-names.js";
import { PluginRegistryError } from "./errors.js";
import { PLUGIN_API_VERSION, pluginIdSchema, pluginManifestSchema } from "./manifest.js";
import type { ContentUpgrade, QuestionPlugin } from "./plugin.js";

/**
 * The boot checks `createQuestionRegistry` runs before it builds anything
 * (ADR-015). Each refusal is a `PluginRegistryError` whose message is a
 * sentence for the operator naming the plugin, or its place in the list when
 * it has no usable id.
 */

const UPPER_CASE_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const ENV_NAME_CHARACTERS = `${UPPER_CASE_LETTERS}0123456789`;

/** Whether a checker part's `envName` is upper-case words of letters and digits, joined by single underscores, starting with a letter. */
function isEnvName(envName: string): boolean {
	return (
		UPPER_CASE_LETTERS.includes(envName.charAt(0)) &&
		envName.split("_").every((word) => word.length > 0 && [...word].every((character) => ENV_NAME_CHARACTERS.includes(character)))
	);
}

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

/** Refuses a plugin whose question type is not its id. */
function checkType(pluginId: string, type: unknown): void {
	if (type !== pluginId) {
		refuse(pluginId, `its question type must be "${pluginId}", not "${String(type)}".`);
	}
}

/**
 * Checks the shared part's content version and upgrade steps, and gives the
 * steps by the version each upgrades from.
 */
function checkContentVersions(pluginId: string, shared: Record<string, unknown>): ContentUpgrade[] {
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

/** The schemas every shared part has, by their name in `schemas`. */
const SHARED_SCHEMA_NAMES = ["content", "contentInput", "studentContent", "answer", "results", "feedback"] as const;

/** Refuses a part that lacks one of the functions it must have, or has an optional one that is not a function. */
function checkFunctions(
	pluginId: string,
	partName: string,
	part: Record<string, unknown>,
	required: readonly string[],
	optional: readonly string[] = [],
): void {
	for (const functionName of required) {
		if (typeof ownProperty(part, functionName) !== "function") {
			refuse(pluginId, `its ${partName} has no ${functionName} function.`);
		}
	}
	for (const functionName of optional) {
		const value = ownProperty(part, functionName);
		if (value !== undefined && typeof value !== "function") {
			refuse(pluginId, `its ${partName}'s ${functionName} must be a function when it is given.`);
		}
	}
}

/**
 * Whether a value can be parsed with: it has a `safeParse` function, as a
 * zod schema does. The function may be inherited, since a schema class may
 * keep its methods on its prototype.
 */
function isSchema(value: unknown): boolean {
	return isRecord(value) && typeof value.safeParse === "function";
}

/** Refuses a shared part that is missing, or lacks one of its schemas, its summariser or its feedbacker. */
function checkSharedPart(pluginId: string, shared: unknown): Record<string, unknown> {
	if (!isRecord(shared)) {
		refuse(pluginId, "it has no shared part.");
	}
	const schemas = ownProperty(shared, "schemas");
	if (!isRecord(schemas)) {
		refuse(pluginId, "its shared part has no schemas.");
	}
	for (const schemaName of SHARED_SCHEMA_NAMES) {
		if (!isSchema(ownProperty(schemas, schemaName))) {
			refuse(pluginId, `its shared part's ${schemaName} schema is not a schema with safeParse.`);
		}
	}
	checkFunctions(pluginId, "shared part", shared, ["summarise", "feedbackFor"]);
	const audienceQuestions = ownProperty(shared, "audienceQuestions");
	if (audienceQuestions !== undefined && audienceQuestions !== true) {
		refuse(pluginId, "its shared part's audienceQuestions must be true when it is given.");
	}
	return shared;
}

/** Refuses a server part, when the plugin has one, that lacks one of its functions. */
function checkServerPart(pluginId: string, plugin: Record<string, unknown>): void {
	const server = ownProperty(plugin, "server");
	if (server === undefined) {
		return;
	}
	if (!isRecord(server)) {
		refuse(pluginId, "its server part is not an object.");
	}
	checkFunctions(pluginId, "server part", server, ["toStoredContent", "toStudentContent", "validateAnswer"], ["acceptAnswer"]);
}

/** Refuses a web part, when the plugin has one, that lacks one of its names or functions. */
function checkWebPart(pluginId: string, plugin: Record<string, unknown>): void {
	const web = ownProperty(plugin, "web");
	if (web === undefined) {
		return;
	}
	if (!isRecord(web)) {
		refuse(pluginId, "its web part is not an object.");
	}
	for (const fieldName of ["label", "noun"]) {
		const value = ownProperty(web, fieldName);
		if (typeof value !== "string" || value.trim() === "") {
			refuse(pluginId, `its web part's ${fieldName} must be a name that is not empty.`);
		}
	}
	const unavailableMessage = ownProperty(web, "unavailableMessage");
	if (unavailableMessage !== undefined && typeof unavailableMessage !== "string") {
		refuse(pluginId, "its web part's unavailableMessage must be text when it is given.");
	}
	const resultsHideCorrect = ownProperty(web, "resultsHideCorrect");
	if (resultsHideCorrect !== undefined && resultsHideCorrect !== true) {
		refuse(pluginId, "its web part's resultsHideCorrect must be true when it is given.");
	}
	checkFunctions(
		pluginId,
		"web part",
		web,
		["emptyDraft", "toDraft", "toContent", "loadStudentComponents", "loadInstructorComponents"],
		["emptyAnswer"],
	);
}

/**
 * Refuses a checker part, when the plugin has one, that lacks one of its
 * functions or its options schema, or whose `envName` could not name
 * configuration variables or would read variables core keeps for itself.
 * Gives the `envName`, or undefined when the plugin has no checker part.
 */
function checkCheckerPart(pluginId: string, plugin: Record<string, unknown>): string | undefined {
	const checked = ownProperty(plugin, "checked");
	if (checked === undefined) {
		return undefined;
	}
	if (!isRecord(checked)) {
		refuse(pluginId, "its checker part is not an object.");
	}
	const envName = ownProperty(checked, "envName");
	if (typeof envName !== "string" || !isEnvName(envName)) {
		refuse(
			pluginId,
			`its checker part's envName, ${JSON.stringify(envName)}, must be upper snake case, such as SHORT_ANSWER.`,
		);
	}
	const reservedVariable = reservedVariableReadBy(envName);
	if (reservedVariable !== undefined) {
		refuse(
			pluginId,
			`its checker part's envName, ${envName}, would read CHECKER_${reservedVariable}, which EngageEd keeps for itself.`,
		);
	}
	if (!isSchema(ownProperty(checked, "options"))) {
		refuse(pluginId, "its checker part's options is not a schema with safeParse.");
	}
	checkFunctions(pluginId, "checker part", checked, ["createChecker", "referencesToCheck", "previewSettings", "toCheckRequest"]);
	return envName;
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
	const idsByEnvName = new Map<string, string>();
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
			refuse(id, `its question type, "${plugin.type}", is already provided by the plugin ${otherId}.`);
		}
		idsByType.set(plugin.type, id);
		const shared = checkSharedPart(id, plugin.shared);
		const upgrades = checkContentVersions(id, shared);
		checkServerPart(id, plugin);
		checkWebPart(id, plugin);
		const envName = checkCheckerPart(id, plugin);
		if (envName !== undefined) {
			for (const [otherEnvName, otherId] of idsByEnvName) {
				if (checkerNamesClash(envName, otherEnvName)) {
					refuse(
						id,
						`its checker part's envName, ${envName}, would read the same CHECKER_ variables as ${otherEnvName}, the plugin ${otherId}'s.`,
					);
				}
			}
			idsByEnvName.set(envName, id);
		}
		return { id, upgrades };
	});
}
