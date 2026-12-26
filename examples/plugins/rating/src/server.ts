import { defineServerPlugin } from "@engageed/plugin-sdk/server";
import { ratingPlugin } from "./plugin.js";

function notImplemented(): never {
	throw new Error("The rating plugin's server part is not implemented yet.");
}

/** The plugin's server entry. An archive's loader reads the default export (ADR-016). */
export default defineServerPlugin({
	...ratingPlugin,
	server: { toStoredContent: notImplemented, toStudentContent: notImplemented, validateAnswer: notImplemented },
});
