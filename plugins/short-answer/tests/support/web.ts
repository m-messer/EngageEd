import type { WebQuestionPlugin } from "@engageed/plugin-sdk/web";
import { type Component } from "vue";
import { type VueWrapper } from "@vue/test-utils";
import { afterEach } from "vitest";

/*
 * The web entry is looked up at run time, by path, so that before it exists
 * each test fails on what it checks instead of the file failing to load.
 */

const WEB_ENTRY = "../../src/web.js";

/** The plugin's web entry, or a failure that names what is missing. */
export async function shortAnswerWebPlugin(): Promise<WebQuestionPlugin> {
	const entry = (await import(/* @vite-ignore */ WEB_ENTRY).catch(() => {
		throw new Error("plugins/short-answer/src/web.ts does not exist yet");
	})) as Record<string, unknown>;
	const found = entry.shortAnswerWebPlugin;
	if (found === undefined) {
		throw new Error("@engageed/plugin-short-answer/web exports no shortAnswerWebPlugin yet");
	}
	return found as WebQuestionPlugin;
}

export async function studentComponent(part: "answer" | "feedback"): Promise<Component> {
	const plugin = await shortAnswerWebPlugin();
	return (await plugin.web.loadStudentComponents())[part];
}

export async function instructorComponent(part: "summary" | "editor" | "results"): Promise<Component> {
	const plugin = await shortAnswerWebPlugin();
	return (await plugin.web.loadInstructorComponents())[part];
}

const mounted: VueWrapper[] = [];

/** Remembers a mounted wrapper so the spec's cleanup unmounts it. */
export function keep<Wrapper extends VueWrapper>(wrapper: Wrapper): Wrapper {
	mounted.push(wrapper);
	return wrapper;
}

/** A place in the document to mount into, as the app's pages give each component. */
export function place(): HTMLElement {
	const element = document.createElement("div");
	document.body.append(element);
	return element;
}

afterEach(() => {
	for (const wrapper of mounted.splice(0)) {
		wrapper.unmount();
	}
	document.body.replaceChildren();
});
