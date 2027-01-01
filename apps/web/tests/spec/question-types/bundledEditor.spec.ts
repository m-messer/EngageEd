import { type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetAuth, setUser } from "../../../src/stores/auth";
import { bundledRegistry, heldEntry } from "../../bundledEntries";
import { type MockedAxios, mountRoute, settle, stubVisualViewport, week3 } from "../../questions";
import { httpError, instructor } from "../../utils";

// F18a, slice shells: the editor of a new question whose bundled type failed
// to load says so, in the words the list and the results use, rather than
// calling the type unknown.

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const mockedAxios = axios as unknown as MockedAxios;

const TYPE = "org.example.bundled";

let wrapper: VueWrapper | undefined;
let unregister: (() => void) | undefined;

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === `/api/collections/${week3.id}`) {
			return { status: 200, data: { collection: week3 } };
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
	unregister?.();
	unregister = undefined;
	vi.restoreAllMocks();
});

describe("the editor", () => {
	test("says the type could not be loaded when a bundled type failed to load, not that it is unknown", async () => {
		const held = heldEntry(TYPE, "Held");
		unregister = bundledRegistry().registerBundledQuestionType(held.entry);

		wrapper = await mountRoute(`/collections/${week3.id}/questions/new?type=${TYPE}`);
		await vi.waitFor(() => expect(held.attempts()).toBe(1));
		held.fail();
		await settle();

		await vi.waitFor(() => expect(document.body.textContent).toContain("This question type could not be loaded. Reload the page to try again."));
		expect(document.body.textContent).not.toContain("Unknown question type");
		expect(document.getElementById("question-editor-form")).toBeNull();
	});
});
