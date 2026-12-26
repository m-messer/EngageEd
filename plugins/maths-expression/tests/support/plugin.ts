import type { QuestionPlugin } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import * as shared from "../../src/index.js";
import * as server from "../../src/server.js";

/*
 * The plugin's two entries are looked up at run time, by the names the
 * first-party slice's tests assume, so that before they exist each test
 * fails on what it checks instead of the whole file failing to load.
 */

/** The shared entry's plugin, or a failure that names the missing export. */
export function sharedPlugin(): QuestionPlugin {
	const found = (shared as unknown as Record<string, unknown>).mathsExpressionPlugin;
	if (found === undefined) {
		throw new Error("@engageed/plugin-maths-expression exports no mathsExpressionPlugin yet");
	}
	return found as QuestionPlugin;
}

/** The server entry's plugin, or a failure that names the missing export. */
export function serverPlugin(): ServerQuestionPlugin {
	const found = (server as unknown as Record<string, unknown>).mathsExpressionServerPlugin;
	if (found === undefined) {
		throw new Error("@engageed/plugin-maths-expression/server exports no mathsExpressionServerPlugin yet");
	}
	return found as ServerQuestionPlugin;
}
