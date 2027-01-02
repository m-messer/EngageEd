import { mathsExpressionServerPlugin } from "@engageed/plugin-maths-expression/server";
import { mcqServerPlugin } from "@engageed/plugin-mcq/server";
import { qaServerPlugin } from "@engageed/plugin-qa/server";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import { shortAnswerServerPlugin } from "@engageed/plugin-short-answer/server";
import { stackServerPlugin } from "@engageed/plugin-stack/server";

export { mathsExpressionServerPlugin, mcqServerPlugin, qaServerPlugin, shortAnswerServerPlugin, stackServerPlugin };

/**
 * The one configured list of installed question types (ADR-015), in the
 * order instructors are offered them in. The API and the worker build their
 * registry from it. Adding a bundled type is one workspace under `plugins/`
 * and one line here.
 */
export const PLUGINS: readonly ServerQuestionPlugin[] = Object.freeze([
	mcqServerPlugin,
	mathsExpressionServerPlugin,
	stackServerPlugin,
	shortAnswerServerPlugin,
	qaServerPlugin,
] as ServerQuestionPlugin[]);
