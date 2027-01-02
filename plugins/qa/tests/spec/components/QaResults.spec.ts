import { afterEach, describe, expect, it } from "vitest";
import { createApp, type App } from "vue";
import QaResults from "../../../src/components/QaResults.vue";

/*
 * F19 "presenter view": the projector passes a type's results component
 * showCorrect and groupLimit (plugin contract 1.2.0). A Q&A slot tallies no
 * answers, so neither changes what it draws, but it takes both as props, so
 * neither lands on the page as an attribute, and draws the same sentence
 * with them as without.
 */

const SENTENCE = "The questions asked in this slot appear in the session's Q&A list.";

let mounted: { app: App; element: HTMLElement } | undefined;

function render(props: Record<string, unknown>): HTMLElement {
	const element = document.createElement("div");
	document.body.append(element);
	const app = createApp(QaResults, { question: {}, results: {}, idPrefix: "r", ...props });
	app.mount(element);
	mounted = { app, element };
	return element;
}

afterEach(() => {
	if (mounted) {
		mounted.app.unmount();
		mounted.element.remove();
		mounted = undefined;
	}
});

describe("QaResults", () => {
	it("draws its sentence when given neither showCorrect nor groupLimit", () => {
		expect(render({}).textContent?.trim()).toBe(SENTENCE);
	});

	it("takes showCorrect false and a groupLimit as props, drawing the same sentence with neither as an attribute", () => {
		const element = render({ showCorrect: false, groupLimit: 3 });

		expect(element.textContent?.trim()).toBe(SENTENCE);
		const attributes = [...element.querySelectorAll("*")].flatMap((node) => node.getAttributeNames());
		expect(attributes).not.toContain("showcorrect");
		expect(attributes).not.toContain("show-correct");
		expect(attributes).not.toContain("grouplimit");
		expect(attributes).not.toContain("group-limit");
	});

	it("declares showCorrect true by default and groupLimit absent by default", () => {
		const declared = (QaResults as { props?: Record<string, { default?: unknown }> }).props ?? {};

		expect(Object.keys(declared)).toEqual(expect.arrayContaining(["showCorrect", "groupLimit"]));
		expect(declared.showCorrect?.default).toBe(true);
		expect(declared.groupLimit?.default).toBeUndefined();
	});
});
