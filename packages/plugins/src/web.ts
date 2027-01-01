import { mathsExpressionWebPlugin } from "@engageed/plugin-maths-expression/web";
import { mcqWebPlugin } from "@engageed/plugin-mcq/web";
import { type BundledWebPlugin, defineBundledWebPlugin, type WebQuestionPlugin } from "@engageed/plugin-sdk/web";
import { shortAnswerWebPlugin } from "@engageed/plugin-short-answer/web";
import { stackWebPlugin } from "@engageed/plugin-stack/web";

export { mathsExpressionWebPlugin, mcqWebPlugin, shortAnswerWebPlugin, stackWebPlugin };

/** An entry for a plugin that is already imported: its descriptor from the plugin, its part given at once. */
function staticEntry(plugin: WebQuestionPlugin): BundledWebPlugin {
	return defineBundledWebPlugin({ type: plugin.type, label: plugin.web.label }, async () => plugin);
}

/**
 * The bundled question types (ADR-015) as entries, in the order of
 * `PLUGINS`, so the web app's registry is built from this list alone. Each
 * names its type and label and gives its web part when loaded. Kept apart
 * from the server list so the API and the worker never load Vue.
 */
export const WEB_PLUGINS: readonly BundledWebPlugin[] = Object.freeze([
	mcqWebPlugin,
	mathsExpressionWebPlugin,
	stackWebPlugin,
	shortAnswerWebPlugin,
].map((plugin) => staticEntry(plugin as WebQuestionPlugin)));
