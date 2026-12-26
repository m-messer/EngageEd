import { mcqWebPlugin } from "@engageed/plugin-mcq/web";
import type { WebQuestionPlugin } from "@engageed/plugin-sdk/web";

export { mcqWebPlugin };

/**
 * The web parts of the installed question types that have moved into their
 * plugin packages (ADR-015), in the order of `PLUGINS`. A package cannot
 * import the web app, so the two maths types, whose web parts are still in
 * `apps/web`, are added by the app's registry until they move too. Kept
 * apart from the server list so the API and the worker never load Vue.
 */
export const WEB_PLUGINS: readonly WebQuestionPlugin[] = Object.freeze([mcqWebPlugin] as WebQuestionPlugin[]);
