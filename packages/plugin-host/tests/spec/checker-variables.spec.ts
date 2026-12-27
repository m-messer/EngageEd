import { describe, expect, it } from "vitest";
import { createServerRegistry } from "@engageed/plugin-sdk/server";
import { SHORT_CHECKED_TYPE, shortCheckedPlugin, shortPlugin } from "@engageed/plugin-sdk/testing";
import { checkerConfigFor, readCheckerConfig, readCheckerVariables } from "../../src/index.js";

// The API and the worker read their checkers' settings with one reader, so a
// plugin never has settings in one that it lacks in the other (ADR-016).

const URL = "http://checker-short:9000";
const registry = createServerRegistry([shortPlugin, shortCheckedPlugin]);

describe("readCheckerVariables", () => {
	it("keeps the CHECKER_* variables that are set, an empty one counting as unset", () => {
		const variables = readCheckerVariables({
			CHECKER_SHORT_URL: URL,
			CHECKER_SHORT_POOL: "",
			CHECKER_SHORT_MODE: undefined,
			DATABASE_URL: "postgres://localhost",
		});

		expect(variables).toEqual({ CHECKER_SHORT_URL: URL });
	});
});

describe("readCheckerConfig", () => {
	it("gives each checked plugin its own variables, by what follows its prefix", () => {
		const present = { CHECKER_SHORT_URL: URL, CHECKER_SHORT_: "x", CHECKER_SHORTER_URL: "x", CHECKER_TIMEOUT_MS: "5" };

		expect(readCheckerConfig(registry, present)).toEqual({ checkerConfigByType: { [SHORT_CHECKED_TYPE]: { URL } }, invalid: [] });
	});

	it("names the variables a plugin refuses, never their values", () => {
		expect(readCheckerConfig(registry, { CHECKER_SHORT_URL: "hunter2" }).invalid).toEqual(["CHECKER_SHORT_URL"]);
	});
});

describe("checkerConfigFor", () => {
	it("finds the settings of a plugin the configuration was not read for, under those it was", () => {
		const checkerVariables = { CHECKER_SHORT_URL: URL, CHECKER_SHORT_POOL: "small" };

		expect(checkerConfigFor(registry, { checkerVariables, checkerConfigByType: {} })).toEqual({
			[SHORT_CHECKED_TYPE]: { URL, POOL: "small" },
		});
		expect(checkerConfigFor(registry, { checkerVariables, checkerConfigByType: { [SHORT_CHECKED_TYPE]: { POOL: "big" } } })).toEqual({
			[SHORT_CHECKED_TYPE]: { URL, POOL: "big" },
		});
	});
});

// F15, slice checker-settings (ADR-016): an installed plugin's settings from
// the install command, stored with it, go over the variables key by key.
describe("checkerConfigFor with stored settings", () => {
	const checkerVariables = { CHECKER_SHORT_URL: URL, CHECKER_SHORT_POOL: "small", CHECKER_SHORT_MODE: "strict" };

	it("puts a plugin's stored settings over its variables, key by key", () => {
		const stored = { [SHORT_CHECKED_TYPE]: { URL: "http://checker-short.example.org:9000", POOL: "big" } };

		expect(checkerConfigFor(registry, { checkerVariables, checkerConfigByType: {} }, stored)).toEqual({
			[SHORT_CHECKED_TYPE]: { URL: "http://checker-short.example.org:9000", POOL: "big", MODE: "strict" },
		});
	});

	it("puts them over the variables the configuration was read for too", () => {
		const stored = { [SHORT_CHECKED_TYPE]: { POOL: "big" } };

		expect(
			checkerConfigFor(registry, { checkerVariables: {}, checkerConfigByType: { [SHORT_CHECKED_TYPE]: { URL, POOL: "small" } } }, stored),
		).toEqual({ [SHORT_CHECKED_TYPE]: { URL, POOL: "big" } });
	});

	it("gives a plugin only its own stored settings", () => {
		const stored = { "org.example.elsewhere": { URL: "http://elsewhere.example.org" } };

		expect(checkerConfigFor(registry, { checkerVariables, checkerConfigByType: {} }, stored)).toEqual({
			[SHORT_CHECKED_TYPE]: { URL, POOL: "small", MODE: "strict" },
		});
	});
});
