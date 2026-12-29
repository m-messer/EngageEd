import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import type { WebQuestionPlugin } from "@engageed/plugin-sdk/web";
import rateOnServer from "../../src/server.js";
import rateInBrowser from "../../src/web.js";

/* The plugin's two entries as EngageEd sees them: by the contract, without the plugin's own types. */

export const ratingServerPlugin: ServerQuestionPlugin = rateOnServer;
export const ratingWebPlugin: WebQuestionPlugin = rateInBrowser;
