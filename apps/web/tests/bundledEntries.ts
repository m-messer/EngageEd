import { defineBundledWebPlugin, type BundledWebPlugin } from "@engageed/plugin-sdk/web";
import { expect } from "vitest";
import * as registry from "../src/question-types";
import { fakeWebPlugin, type FakeLoaders } from "./fakePlugins";

// Bundled question types whose web part a spec loads by hand (F18a, slice
// registry). The app's registry takes bundled plugins as entries: a
// descriptor and a `load`. The seam these specs need is
// `registerBundledQuestionType(entry)` beside `registerQuestionType`: it
// adds an entry after the built-in ones and returns a function that removes
// it again, with whatever it loaded. The registry's functions are read off
// the module when a spec runs, so a missing one fails that test by name.

/** What the registry gives a spec, by name. */
interface BundledRegistry {
	registerBundledQuestionType(entry: BundledWebPlugin): () => void;
	offeredQuestionTypes(): { type: string, label: string }[];
	loadQuestionTypes(types: readonly string[]): Promise<void>;
	questionTypeLoading(type: string): boolean;
	questionTypeFailed(type: string): boolean;
}

/** The registry's bundled-type functions, or a failure naming the first one it lacks. */
export function bundledRegistry(): BundledRegistry {
	const exported = registry as unknown as Record<string, unknown>;
	for (const name of ["registerBundledQuestionType", "offeredQuestionTypes", "loadQuestionTypes", "questionTypeLoading", "questionTypeFailed"]) {
		expect(exported[name], `src/question-types exports ${name}`).toBeTypeOf("function");
	}
	return exported as unknown as BundledRegistry;
}

/**
 * A bundled entry of its own whose `load` waits for the spec: each call to
 * `load` starts an attempt the spec finishes with `succeed` or `fail`.
 */
export function heldEntry(type: string, label = "Held", loaders: Partial<FakeLoaders> = {}, pluginType = type) {
	type Plugin = ReturnType<typeof fakeWebPlugin>;
	const attempts: { promise: Promise<Plugin>, resolve(plugin: Plugin): void, reject(error: Error): void }[] = [];
	const entry = defineBundledWebPlugin({ type, label }, async () => {
		let resolve!: (plugin: Plugin) => void;
		let reject!: (error: Error) => void;
		const promise = new Promise<Plugin>((resolveAttempt, rejectAttempt) => {
			resolve = resolveAttempt;
			reject = rejectAttempt;
		});
		attempts.push({ promise, resolve, reject });
		return promise;
	});
	return {
		entry,
		attempts: () => attempts.length,
		succeed: (index = attempts.length - 1) => attempts[index].resolve(fakeWebPlugin(pluginType, loaders, label)),
		fail: (index = attempts.length - 1) => attempts[index].reject(new Error("The chunk could not be fetched.")),
	};
}
