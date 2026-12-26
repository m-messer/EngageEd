import { defineWebPlugin } from "@engageed/plugin-sdk/web";
import { ratingPlugin } from "./plugin.js";

function notImplemented(): never {
	throw new Error("The rating plugin's web part is not implemented yet.");
}

/** The plugin's web entry. An archive's loader reads the default export (ADR-016). */
export default defineWebPlugin({
	...ratingPlugin,
	web: {
		label: "Rating",
		noun: "rating question",
		emptyDraft: notImplemented,
		toDraft: notImplemented,
		toContent: notImplemented,
		loadStudentComponents: notImplemented,
		loadInstructorComponents: notImplemented,
	},
});
