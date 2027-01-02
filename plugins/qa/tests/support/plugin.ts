import type { QuestionPlugin } from "@engageed/plugin-sdk";
import type { ServerQuestionPlugin } from "@engageed/plugin-sdk/server";

/*
 * F18 "Q&A", api-slot slice: the Q&A slot plugin's entries, looked up at run
 * time by the names the implementation must export, so that before the
 * plugin exists each test fails saying what is missing instead of the whole
 * file failing to load.
 *
 * - src/index.ts exports `qaPlugin`, the shared entry, and `QA_TYPE`.
 * - src/server.ts exports `qaServerPlugin`.
 * - src/descriptor.ts exports `QA_TYPE` and `qaDescriptor`, importing nothing.
 */

const SHARED_ENTRY = "../../src/index.js";
const SERVER_ENTRY = "../../src/server.js";
const DESCRIPTOR_ENTRY = "../../src/descriptor.js";

/** The plugin's id, which is also its question type (ADR-015). */
export const QA_TYPE = "io.github.m-messer.engageed.qa";

async function entry(path: string, missing: string): Promise<Record<string, unknown>> {
	try {
		return (await import(/* @vite-ignore */ path)) as Record<string, unknown>;
	} catch {
		throw new Error(missing);
	}
}

/** A named export of one of the plugin's entries, or a failure that names what is missing. */
async function exported<Found>(path: string, name: string): Promise<Found> {
	const module = await entry(path, `plugins/qa has no ${path.slice("../../".length).replace(".js", ".ts")} yet`);
	const found = module[name];
	if (found === undefined) {
		throw new Error(`plugins/qa/${path.slice("../../".length)} exports no ${name} yet`);
	}
	return found as Found;
}

/** The shared entry's plugin. */
export function sharedPlugin(): Promise<QuestionPlugin> {
	return exported<QuestionPlugin>(SHARED_ENTRY, "qaPlugin");
}

/** A named export of the shared entry. */
export function sharedExport<Found>(name: string): Promise<Found> {
	return exported<Found>(SHARED_ENTRY, name);
}

/** The server entry's plugin. */
export function serverPlugin(): Promise<ServerQuestionPlugin> {
	return exported<ServerQuestionPlugin>(SERVER_ENTRY, "qaServerPlugin");
}

/** A named export of the descriptor. */
export function descriptorExport<Found>(name: string): Promise<Found> {
	return exported<Found>(DESCRIPTOR_ENTRY, name);
}

/** The flag a plugin's shared part sets when its questions collect audience questions instead of answers. */
export function audienceQuestionsOf(plugin: QuestionPlugin): unknown {
	return (plugin.shared as { audienceQuestions?: unknown }).audienceQuestions;
}
