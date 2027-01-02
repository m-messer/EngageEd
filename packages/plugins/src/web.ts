import { mcqDescriptor } from "@engageed/plugin-mcq/descriptor";
import { mathsExpressionDescriptor } from "@engageed/plugin-maths-expression/descriptor";
import { stackDescriptor } from "@engageed/plugin-stack/descriptor";
import { shortAnswerDescriptor } from "@engageed/plugin-short-answer/descriptor";
import { qaDescriptor } from "@engageed/plugin-qa/descriptor";
import { type BundledWebPlugin, defineBundledWebPlugin, type WebQuestionPlugin } from "@engageed/plugin-sdk/web";

/**
 * The bundled question types (ADR-015) as entries, in the order of
 * `PLUGINS`, so the web app's registry is built from this list alone. Each
 * holds its plugin's descriptor, imported statically, and loads the plugin's
 * web part with a dynamic import, so the first load holds no plugin's schemas
 * or components (F18a). Kept apart from the server list so the API and the
 * worker never load Vue.
 */
export const WEB_PLUGINS: readonly BundledWebPlugin[] = Object.freeze([
	defineBundledWebPlugin(mcqDescriptor, () => import("@engageed/plugin-mcq/web").then((module) => module.mcqWebPlugin) as Promise<WebQuestionPlugin>),
	defineBundledWebPlugin(mathsExpressionDescriptor, () => import("@engageed/plugin-maths-expression/web").then((module) => module.mathsExpressionWebPlugin) as Promise<WebQuestionPlugin>),
	defineBundledWebPlugin(stackDescriptor, () => import("@engageed/plugin-stack/web").then((module) => module.stackWebPlugin) as Promise<WebQuestionPlugin>),
	defineBundledWebPlugin(shortAnswerDescriptor, () => import("@engageed/plugin-short-answer/web").then((module) => module.shortAnswerWebPlugin) as Promise<WebQuestionPlugin>),
	defineBundledWebPlugin(qaDescriptor, () => import("@engageed/plugin-qa/web").then((module) => module.qaWebPlugin) as Promise<WebQuestionPlugin>),
]);
