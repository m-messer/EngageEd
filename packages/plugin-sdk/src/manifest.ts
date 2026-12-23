import { parse } from "semver";
import { z } from "zod";

/**
 * The version of the plugin contract this core implements (ADR-015). It is
 * semantic: a minor version adds to the contract without breaking a plugin
 * written for an earlier one, a major version breaks some. A plugin says
 * which versions it works with in its manifest's `requires`.
 */
export const PLUGIN_API_VERSION = "1.0.0";

/** The longest plugin id; a stored question's `type` holds it, so it bounds that too. */
export const PLUGIN_ID_MAX_LENGTH = 120;

/**
 * A plugin's id: a reverse domain name its publisher controls, in lower case,
 * with at least three labels, such as `uk.ac.kcl.essay`. Two publishers can
 * then never pick the same id, which a catalogue of plugins needs. A
 * plugin's question type is its id, except for the first-party types named
 * in `FIRST_PARTY_TYPES`.
 */
export const pluginIdSchema = z
	.string()
	.max(PLUGIN_ID_MAX_LENGTH, `A plugin id has at most ${PLUGIN_ID_MAX_LENGTH} characters.`)
	.refine(
		isReverseDomainName,
		"A plugin id is a reverse domain name in lower case with at least three parts, such as uk.ac.kcl.essay.",
	);

const LOWER_CASE_LETTERS = "abcdefghijklmnopqrstuvwxyz";
const LABEL_CHARACTERS = `${LOWER_CASE_LETTERS}0123456789-`;

/** Whether an id is three or more labels joined by dots, each starting with a letter and holding only letters, digits and hyphens. */
function isReverseDomainName(id: string): boolean {
	const labels = id.split(".");
	return (
		labels.length >= 3 &&
		labels.every((label) => {
			const characters = [...label];
			return (
				characters.length > 0 &&
				LOWER_CASE_LETTERS.includes(characters[0]) &&
				characters.every((character) => LABEL_CHARACTERS.includes(character))
			);
		})
	);
}

/** Whether a version is exactly `major.minor.patch` with an optional pre-release and build, and no prefix or spaces. */
function isSemanticVersion(version: string): boolean {
	const parsed = parse(version);
	if (parsed === null) {
		return false;
	}
	const build = parsed.build.length > 0 ? `+${parsed.build.join(".")}` : "";
	return `${parsed.version}${build}` === version;
}

/**
 * What a plugin says about itself. Core reads it before anything else in the
 * plugin and refuses the plugin, naming it, when it does not parse or its
 * `requires` does not include `PLUGIN_API_VERSION`.
 */
export const pluginManifestSchema = z
	.object({
		id: pluginIdSchema,
		/** The plugin's name for people: "Multiple choice". */
		name: z.string().trim().min(1, "A plugin needs a name.").max(80, "A plugin's name has at most 80 characters."),
		/** The plugin's own version, semantic. */
		version: z.string().refine(isSemanticVersion, "A plugin's version is a semantic version, such as 1.2.0."),
		/** The plugin contract versions it works with, as a semantic version range: "^1.0.0". */
		requires: z.string().trim().min(1, "A plugin must say which plugin contract versions it works with.").max(100),
		/** Who publishes it: a person, an institution or a company. */
		publisher: z.string().trim().min(1, "A plugin must name its publisher.").max(120),
		/**
		 * Its licence, as an SPDX expression. A plugin runs inside EngageEd, so
		 * its licence must be compatible with AGPL-3.0-or-later (ADR-015).
		 */
		licence: z.string().trim().min(1, "A plugin must give its licence.").max(100),
		homepage: z.url().optional(),
		/** Where to ask for help with it. */
		support: z.url().optional(),
		maturity: z.enum(["alpha", "beta", "stable"]),
	})
	.strict();

export type PluginManifest = z.infer<typeof pluginManifestSchema>;

/**
 * The first-party question types, by the id of the plugin that provides
 * each. Their questions were stored before plugins existed, under these
 * short types, and a stored version is never rewritten (ADR-010), so these
 * plugins alone keep a type that is not their id.
 */
export const FIRST_PARTY_TYPES: Readonly<Record<string, string>> = {
	"io.github.m-messer.engageed.mcq": "mcq",
	"io.github.m-messer.engageed.maths-expression": "mathsExpression",
	"io.github.m-messer.engageed.stack": "stack",
};
