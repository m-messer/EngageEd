import { type Component } from "vue";
import { type VueWrapper } from "@vue/test-utils";
import { afterEach } from "vitest";

/*
 * The student's components are looked up at run time, by path, so that
 * before they exist each test fails on what it checks instead of the file
 * failing to load. The web entry that will load them comes in a later slice.
 */

const STUDENT_COMPONENTS = {
	answer: "ShortAnswerAnswer",
	feedback: "ShortAnswerFeedback",
};

/** One of the student's components, or a failure that names the missing file. */
export async function studentComponent(part: keyof typeof STUDENT_COMPONENTS): Promise<Component> {
	const file = `src/components/${STUDENT_COMPONENTS[part]}.vue`;
	const found = (await import(/* @vite-ignore */ `../../${file}`).catch(() => {
		throw new Error(`plugins/short-answer/${file} does not exist yet`);
	})) as { default?: Component };
	if (found.default === undefined) {
		throw new Error(`plugins/short-answer/${file} has no component yet`);
	}
	return found.default;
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
