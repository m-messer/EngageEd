import { mathsExpressionWebPlugin } from "@engageed/plugin-maths-expression/web";
import { mcqWebPlugin } from "@engageed/plugin-mcq/web";
import type { WebQuestionPlugin } from "@engageed/plugin-sdk/web";
import { stackWebPlugin } from "@engageed/plugin-stack/web";

export { mathsExpressionWebPlugin, mcqWebPlugin, stackWebPlugin };

/**
 * The web parts of the installed question types (ADR-015), in the order of
 * `PLUGINS`, so the web app's registry is built from this list alone. Kept
 * apart from the server list so the API and the worker never load Vue.
 */
export const WEB_PLUGINS: readonly WebQuestionPlugin[] = Object.freeze([
	mcqWebPlugin,
	mathsExpressionWebPlugin,
	stackWebPlugin,
] as WebQuestionPlugin[]);
