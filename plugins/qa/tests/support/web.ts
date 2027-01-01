import type { WebQuestionPlugin } from "@engageed/plugin-sdk/web";

/*
 * The web entry, src/web.ts exporting `qaWebPlugin`, looked up at run time
 * by path, so that before it exists each test fails on what it checks
 * instead of the file failing to load. Its components come in a later slice;
 * here only its loaders are checked.
 */

const WEB_ENTRY = "../../src/web.js";

/** The plugin's web entry, or a failure that names what is missing. */
export async function qaWebPlugin(): Promise<WebQuestionPlugin> {
	const entry = (await import(/* @vite-ignore */ WEB_ENTRY).catch(() => {
		throw new Error("plugins/qa/src/web.ts does not exist yet");
	})) as Record<string, unknown>;
	const found = entry.qaWebPlugin;
	if (found === undefined) {
		throw new Error("plugins/qa/src/web.ts exports no qaWebPlugin yet");
	}
	return found as WebQuestionPlugin;
}
