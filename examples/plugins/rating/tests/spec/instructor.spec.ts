import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { nextTick } from "vue";
import { createVuetify } from "vuetify";
import { createWebRegistry } from "@engageed/plugin-sdk/web";
import { ratingWebPlugin } from "../support/plugin.js";
import { nameOf, numbersIn, plainText } from "../support/accessibility.js";
import { content, resultsOf, storedQuestion } from "../support/fixtures.js";

/* What an instructor sees of the sample type: its editor, its summary in the list and its results. */

const mounted: { unmount(): void }[] = [];

afterEach(() => {
	for (const wrapper of mounted.splice(0)) {
		wrapper.unmount();
	}
	document.body.replaceChildren();
});

/** Whether the plugin's input schema takes a draft's content. */
function accepts(draft: unknown): boolean {
	return ratingWebPlugin.shared.schemas.contentInput.safeParse(ratingWebPlugin.web.toContent(draft)).success;
}

/** Mounts one of the instructor's components with the props every one of them takes. */
async function mountPart(part: "summary" | "editor" | "results", props: Record<string, unknown>) {
	const components = await ratingWebPlugin.web.loadInstructorComponents();
	const place = document.createElement("div");
	document.body.append(place);
	const wrapper = mount(components[part], {
		props: { idPrefix: "rating", ...props },
		global: { plugins: [createVuetify()] },
		attachTo: place,
	});
	mounted.push(wrapper);
	return wrapper;
}

/** Mounts the editor on a stored question's draft, keeping any draft it sends back. */
async function mountEditor(readonly = false) {
	let draft: unknown = ratingWebPlugin.web.toDraft(content);
	const wrapper = await mountPart("editor", {
		modelValue: draft,
		readonly,
		"onUpdate:modelValue": (changed: unknown) => {
			draft = changed;
			void wrapper.setProps({ modelValue: changed });
		},
	});
	/** The field of a name, by its label. */
	function field(name: string) {
		const found = wrapper.findAll<HTMLInputElement>("input").find((input) => nameOf(input.element) === name);
		if (found === undefined) {
			throw new Error(`The editor has no field labelled "${name}".`);
		}
		return found;
	}
	return {
		field,
		draft: () => draft,
		async type(name: string, value: string) {
			await field(name).trigger("focus");
			await field(name).setValue(value);
			await field(name).trigger("change");
			await field(name).trigger("blur");
			await nextTick();
		},
	};
}

describe("editing a rating question", () => {
	it("starts a new question on a scale that can be saved", () => {
		expect(accepts(ratingWebPlugin.web.emptyDraft())).toBe(true);
	});

	it("shows the stored scale in fields named for what they set", async () => {
		const { field, draft } = await mountEditor();

		expect(["Minimum", "Maximum", "Minimum label", "Maximum label"].map((name) => field(name).element.value)).toEqual(["1", "5", "Never", "Always"]);
		expect(ratingWebPlugin.web.toContent(draft())).toEqual(content);
	});

	it("gives the content to send as the instructor typed it, the ends as numbers", async () => {
		const { type, draft } = await mountEditor();

		await type("Minimum", "0");
		await type("Maximum", "10");
		await type("Minimum label", "Not at all");
		await type("Maximum label", "Completely");

		expect(ratingWebPlugin.web.toContent(draft())).toEqual({ minimum: 0, maximum: 10, minimumLabel: "Not at all", maximumLabel: "Completely" });
	});

	it("does not take an emptied end for a number", async () => {
		const { type, draft } = await mountEditor();
		expect(accepts(draft())).toBe(true);

		await type("Minimum", "");

		expect(accepts(draft())).toBe(false);
	});

	it("cannot be changed when it is read-only", async () => {
		const { field } = await mountEditor(true);

		for (const name of ["Minimum", "Maximum", "Minimum label", "Maximum label"]) {
			const { readOnly, disabled } = field(name).element;
			expect(readOnly || disabled, name).toBe(true);
		}
	});
});

describe("a rating question in the list", () => {
	it("says the scale and what its ends mean", async () => {
		const text = plainText((await mountPart("summary", { question: storedQuestion() })).text());

		expect(numbersIn(text)).toEqual(expect.arrayContaining([1, 5]));
		expect(text).toContain("Never");
		expect(text).toContain("Always");
	});
});

describe("a rating question's results", () => {
	it("give every value's count in words, in a row of its own, with a name for any bar drawn", async () => {
		const wrapper = await mountPart("results", { question: storedQuestion(), results: resultsOf([0, 2, 0, 1, 8], 4.36) });

		const rows = wrapper.findAll("li, tbody tr");
		expect(rows.map((row) => numbersIn(plainText(row.text())).slice(0, 2))).toEqual([[1, 0], [2, 2], [3, 0], [4, 1], [5, 8]]);
		const bars = wrapper.findAll("[role=progressbar], [role=meter], [role=img]");
		expect(bars.filter((bar) => nameOf(bar.element) === "")).toEqual([]);
	});

	it("give the mean to one decimal place", async () => {
		const wrapper = await mountPart("results", { question: storedQuestion(), results: resultsOf([0, 2, 0, 1, 8], 48 / 11) });

		const text = plainText(wrapper.text());
		expect(text.toLowerCase()).toContain("mean");
		expect(text).toContain("4.4");
		expect(text).not.toContain("4.36");
	});

	it("give no number for the mean before anyone answers", async () => {
		const wrapper = await mountPart("results", { question: storedQuestion(), results: resultsOf([0, 0, 0, 0, 0], null) });

		const text = plainText(wrapper.text());
		expect(wrapper.findAll("li, tbody tr")).toHaveLength(5);
		for (const wrong of ["null", "NaN", "0.0"]) {
			expect(text).not.toContain(wrong);
		}
	});
});

/*
 * F19 "presenter view": plugin contract 1.2 lets a plugin declare, with
 * resultsHideCorrect on its web part, that its results component can hide
 * which answer is correct, so the projector may draw its results before the
 * answer is revealed. The sample leaves it out, as a plugin written for 1.0
 * does: no rating is right, but the projector then shows its sentence in
 * place of the results until the answer is revealed, and the plugin still
 * installs (ADR-017).
 */
describe("the sample against plugin contract 1.2", () => {
	it("does not declare resultsHideCorrect on its web part", () => {
		expect(Object.hasOwn(ratingWebPlugin.web, "resultsHideCorrect")).toBe(false);
	});

	it("still requires ^1.0.0 and installs in the web app's registry", () => {
		expect(ratingWebPlugin.manifest.requires).toBe("^1.0.0");

		const registry = createWebRegistry([ratingWebPlugin]);

		expect(registry.plugin(ratingWebPlugin.type)).toBe(ratingWebPlugin);
	});
});
