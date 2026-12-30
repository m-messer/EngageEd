import type { QuestionPlugin } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import * as shared from "../../src/index.js";

/*
 * The plugin's entries are looked up at run time, by the names the shared
 * slice's tests assume, so that before they exist each test fails on what it
 * checks instead of the whole file failing to load.
 */

const SERVER_ENTRY = "../../src/server.js";

/** The shared entry's plugin, or a failure that names the missing export. */
export function sharedPlugin(): QuestionPlugin {
	const found = (shared as unknown as Record<string, unknown>).shortAnswerPlugin;
	if (found === undefined) {
		throw new Error("@engageed/plugin-short-answer exports no shortAnswerPlugin yet");
	}
	return found as QuestionPlugin;
}

/** A named export of the shared entry, or a failure that names it. */
export function sharedExport<Found>(name: string): Found {
	const found = (shared as unknown as Record<string, unknown>)[name];
	if (found === undefined) {
		throw new Error(`@engageed/plugin-short-answer exports no ${name} yet`);
	}
	return found as Found;
}

/** The server entry's plugin, or a failure that names what is missing. */
export async function serverPlugin(): Promise<ServerQuestionPlugin> {
	let entry: Record<string, unknown>;
	try {
		entry = (await import(/* @vite-ignore */ SERVER_ENTRY)) as Record<string, unknown>;
	} catch {
		throw new Error("@engageed/plugin-short-answer has no src/server.ts yet");
	}
	const found = entry.shortAnswerServerPlugin;
	if (found === undefined) {
		throw new Error("@engageed/plugin-short-answer/server exports no shortAnswerServerPlugin yet");
	}
	return found as ServerQuestionPlugin;
}
