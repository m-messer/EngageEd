import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, expect, test } from "vitest";
import AddQuestionButton from "../../../../src/components/questions/AddQuestionButton.vue";
import { router, settle, stubVisualViewport, vuetify, week3 } from "../../../questions";

// The menu of question types is a list of links. A list may only hold list
// items, so each link sits in one: axe reported aria-required-children on the
// open menu, which the live install spec found.

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

let wrapper: VueWrapper | undefined;

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	document.body.innerHTML = "";
});

test("the open menu is a list whose every child is a list item holding one type's link", async () => {
	wrapper = mount(AddQuestionButton, {
		props: { collectionId: week3.id },
		global: { plugins: [vuetify, router] },
		attachTo: document.body,
	});
	await settle();
	const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent?.trim() === "Add a question");
	expect(button, "a button named Add a question").toBeDefined();

	button!.click();
	await settle();

	const list = document.querySelector<HTMLElement>('[aria-label="Question types"]');
	expect(list, "the menu of question types").not.toBeNull();
	expect(list!.getAttribute("role")).toBe("list");
	const children = [...list!.children];
	expect(children.length).toBeGreaterThan(1);
	for (const child of children) {
		expect(child.getAttribute("role"), child.outerHTML).toBe("listitem");
		expect(child.querySelectorAll("a"), child.outerHTML).toHaveLength(1);
	}
});
