import { WEB_PLUGINS } from "@engageed/plugins/web";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { preloadInstructorComponents, preloadQuestionTypes, questionType, questionTypes, refreshInstalledPlugins, registerQuestionType } from "../../../src/question-types";
import { bundledRegistry, heldEntry } from "../../bundledEntries";
import { fakeWebPlugin, heldLoads } from "../../fakePlugins";
import type { MockedAxios } from "../../questions";
import { deferred, httpError } from "../../utils";

// F18a, slice registry: the registry knows a bundled type from its
// descriptor before its web part has loaded, loads the part on demand, and
// treats a part that fails to load as an installed plugin's code that
// failed. Each test registers entries of its own, under types no other test
// uses, whose `load` it finishes by hand. Nothing here depends on whether
// the built-in entries load their parts statically.

const mockedAxios = axios as unknown as MockedAxios;

let unregister: (() => void)[] = [];

/** Registers an entry for the length of one test. */
function register(entry: Parameters<ReturnType<typeof bundledRegistry>["registerBundledQuestionType"]>[0]) {
	unregister.push(bundledRegistry().registerBundledQuestionType(entry));
}

beforeEach(() => {
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
	for (const remove of unregister) {
		remove();
	}
	unregister = [];
	vi.restoreAllMocks();
});

describe("offeredQuestionTypes", () => {
	test("lists the built-in bundled types in order, then a registered one before it has loaded, with its descriptor's label", () => {
		const held = heldEntry("org.example.offered", "Offered");
		register(held.entry);

		const offered = bundledRegistry().offeredQuestionTypes();

		const builtIn = (WEB_PLUGINS as unknown as { descriptor?: { type: string }, type: string }[]).map((entry) => entry.descriptor?.type ?? entry.type);
		expect(offered.map((offeredType) => offeredType.type)).toEqual([...builtIn, "org.example.offered"]);
		expect(offered.at(-1)).toEqual({ type: "org.example.offered", label: "Offered" });
		expect(questionType("org.example.offered")).toBeUndefined();
		expect(held.attempts(), "offering a type does not load it").toBe(0);
	});
});

describe("loadQuestionTypes", () => {
	test("loads a type's part once while it is pending and once more never after it succeeded, then the type is registered", async () => {
		const held = heldEntry("org.example.once");
		register(held.entry);
		const { loadQuestionTypes, questionTypeLoading, questionTypeFailed } = bundledRegistry();
		expect(questionTypeLoading("org.example.once"), "a bundled type that has not loaded").toBe(true);
		expect(questionType("org.example.once")).toBeUndefined();

		const first = loadQuestionTypes(["org.example.once"]);
		const second = loadQuestionTypes(["org.example.once", "org.example.once"]);
		expect(held.attempts()).toBe(1);
		held.succeed();
		await Promise.all([first, second]);

		expect(questionType("org.example.once")?.web.label).toBe("Held");
		expect(questionTypeLoading("org.example.once")).toBe(false);
		expect(questionTypeFailed("org.example.once")).toBe(false);
		await loadQuestionTypes(["org.example.once"]);
		expect(held.attempts()).toBe(1);
	});

	test("ignores a type no entry names, and loads only the types it is given", async () => {
		const wanted = heldEntry("org.example.wanted");
		const other = heldEntry("org.example.other");
		register(wanted.entry);
		register(other.entry);

		const loading = bundledRegistry().loadQuestionTypes(["org.example.unheard-of", "org.example.wanted"]);
		wanted.succeed();
		await expect(loading).resolves.toBeUndefined();

		expect(wanted.attempts()).toBe(1);
		expect(other.attempts()).toBe(0);
		expect(bundledRegistry().questionTypeLoading("org.example.unheard-of"), "not a bundled type, and no installed list is being read").toBe(false);
	});

	test("never rejects when a load fails: the type is failed, not loading, and a later call tries again", async () => {
		const held = heldEntry("org.example.flaky");
		register(held.entry);
		const { loadQuestionTypes, questionTypeLoading, questionTypeFailed } = bundledRegistry();

		const failing = loadQuestionTypes(["org.example.flaky"]);
		held.fail();
		await expect(failing).resolves.toBeUndefined();
		expect(questionTypeFailed("org.example.flaky")).toBe(true);
		expect(questionTypeLoading("org.example.flaky")).toBe(false);
		expect(questionType("org.example.flaky")).toBeUndefined();

		const retrying = loadQuestionTypes(["org.example.flaky"]);
		expect(held.attempts(), "a failed load is forgotten").toBe(2);
		held.succeed();
		await retrying;

		expect(questionType("org.example.flaky")).toBeDefined();
		expect(questionTypeFailed("org.example.flaky")).toBe(false);
	});

	test("does not register a part that disagrees with its descriptor, and counts the type as failed", async () => {
		const disagreeing = heldEntry("org.example.described", "Described", {}, "org.example.disguised");
		register(disagreeing.entry);

		const loading = bundledRegistry().loadQuestionTypes(["org.example.described"]);
		disagreeing.succeed();
		await loading;

		expect(questionType("org.example.described")).toBeUndefined();
		expect(questionType("org.example.disguised")).toBeUndefined();
		expect(bundledRegistry().questionTypeFailed("org.example.described")).toBe(true);
	});
});

describe("questionTypes", () => {
	test("keeps bundled types in their entries' order, then the installed ones, however their loads finish", async () => {
		const first = heldEntry("org.example.first", "First");
		const second = heldEntry("org.example.second", "Second");
		register(first.entry);
		register(second.entry);
		unregister.push(registerQuestionType(fakeWebPlugin("org.example.installed", {}, "Installed")));
		const ours = () => questionTypes().map((plugin) => plugin.type).filter((type) => type.startsWith("org.example."));

		const loading = bundledRegistry().loadQuestionTypes(["org.example.first", "org.example.second"]);
		second.succeed();
		await vi.waitFor(() => expect(questionType("org.example.second")).toBeDefined());
		expect(ours(), "a later entry that loads first still follows the bundled ones before it, ahead of the installed").toEqual(["org.example.second", "org.example.installed"]);
		first.succeed();
		await loading;

		expect(ours()).toEqual(["org.example.first", "org.example.second", "org.example.installed"]);
	});
});

describe("questionTypeLoading and questionTypeFailed", () => {
	test("a type the registry lacks is loading while the installed list is being read, and not once it has been read", async () => {
		const reply = deferred<never>();
		mockedAxios.get.mockImplementation(async (url: string) => {
			if (url === "/api/plugins") {
				return reply.promise;
			}
			throw httpError(404, { error: "Not found." }, url);
		});
		const { questionTypeLoading } = bundledRegistry();
		expect(questionTypeLoading("org.example.arriving")).toBe(false);

		const reading = refreshInstalledPlugins();
		await vi.waitFor(() => expect(questionTypeLoading("org.example.arriving")).toBe(true));

		reply.resolve({ status: 200, data: { plugins: [], digest: "empty" }, headers: {} } as never);
		await reading;
		expect(questionTypeLoading("org.example.arriving")).toBe(false);
	});
});

describe("preloading", () => {
	test("preloadQuestionTypes loads every bundled part and its student components, never the instructor's; preloadInstructorComponents does the instructor's", async () => {
		const components = heldLoads();
		const held = heldEntry("org.example.preloaded", "Preloaded", components.loaders);
		register(held.entry);

		const preloading = preloadQuestionTypes();
		await vi.waitFor(() => expect(held.attempts()).toBe(1));
		held.succeed();
		await vi.waitFor(() => expect(components.student.calls()).toBe(1));
		components.student.finish({ answer: {}, feedback: {} } as never);
		await preloading;

		expect(questionType("org.example.preloaded")).toBeDefined();
		expect(components.instructor.calls(), "a student's page never loads an instructor's components").toBe(0);

		const instructorPreloading = preloadInstructorComponents();
		await vi.waitFor(() => expect(components.instructor.calls()).toBe(1));
		components.instructor.finish({ summary: {}, editor: {}, results: {} } as never);
		await instructorPreloading;
		expect(held.attempts(), "the part loaded once").toBe(1);
	});
});
