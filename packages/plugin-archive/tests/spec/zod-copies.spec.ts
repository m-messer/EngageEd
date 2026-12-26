import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	createQuestionRegistry,
	feedbackVerdictSchema,
	idInputSchema,
	multilineText,
	optionalMultilineText,
	resultsBaseShape,
	type QuestionPlugin,
} from "@engageed/plugin-sdk";
import { afterAll, describe, expect, it } from "vitest";
import * as hostZod from "zod";

/*
 * An installed plugin carries its own zod (ADR-016), but builds its schemas
 * partly from the SDK's, which are made with the host's zod. These tests
 * decide whether that design holds: they build a plugin with a zod that is
 * another module instance, once of the host's own version and once of an
 * older one, compose it with the SDK's schemas and put it through the
 * registry. If they fail, zod has to become a module the host shares.
 */

type Zod = typeof hostZod;

const copyFolder = mkdtempSync(join(tmpdir(), "engageed-second-zod-"));

afterAll(() => {
	rmSync(copyFolder, { recursive: true, force: true });
});

/** Copies the host's zod to a folder of its own and loads it from there, so Node cannot give back the instance it has. */
async function loadCopyOfHostZod(): Promise<Zod> {
	const installed = dirname(createRequire(import.meta.url).resolve("zod/package.json"));
	const copy = join(copyFolder, "node_modules", "zod");
	cpSync(installed, copy, { recursive: true });
	return (await import(pathToFileURL(join(copy, "index.js")).href)) as Zod;
}

/** Loads the older zod, whose types differ from the host's in ways these schemas do not touch. */
async function loadOlderZod(): Promise<Zod> {
	return (await import("zod-4-0")) as unknown as Zod;
}

const copies = [
	{ name: "a second copy of the host's zod", pluginZod: await loadCopyOfHostZod() },
	{ name: "zod 4.0, older than the host's", pluginZod: await loadOlderZod() },
];

const TYPE = "org.example.ordering";
const ITEM_ID = "3f1c1a52-6a55-4b0e-9d63-0f4b1f0a7c11";
const RESULTS_BASE = {
	sessionId: "0f8c1c1e-5b0a-4f0e-8f43-6f2e6c1d2a10",
	questionId: "7d9c5a36-3c1d-4a52-8a35-0b6f5a0f9e21",
	version: 3,
	responseCount: 2,
};

/** A plugin whose every schema mixes its own zod with what the SDK exports. */
function createPlugin({ z }: Zod): QuestionPlugin {
	const text = multilineText({ required: "You must enter the item's text.", tooLong: "An item is too long." }, 20);
	const hint = optionalMultilineText({ invalid: "The hint must be text.", tooLong: "The hint is too long." }, 20);
	const content = z.strictObject({
		hint: hint.optional(),
		items: z
			.array(z.object({ id: idInputSchema, text }), { error: "You must give the items." })
			.min(1, "An ordering question needs an item.")
			.refine((items) => new Set(items.map((item) => item.id)).size === items.length, "Each item can appear only once."),
	});
	return {
		manifest: {
			id: TYPE,
			name: "Ordering",
			version: "1.0.0",
			requires: "^1.0.0",
			publisher: "Example Org",
			licence: "MIT",
			maturity: "alpha",
		},
		type: TYPE,
		shared: {
			schemas: {
				content,
				contentInput: content,
				studentContent: z.object({ items: z.array(z.object({ id: idInputSchema, text })) }),
				answer: z.strictObject({ order: z.union([z.array(idInputSchema), z.null()]) }),
				results: z.object({ ...resultsBaseShape, right: z.number().int() }),
				feedback: z.object({ verdict: feedbackVerdictSchema, order: z.array(idInputSchema) }),
			},
			contentVersion: 1,
			summarise: (_content, entries) => ({ right: entries.length }),
			feedbackFor: () => ({ verdict: "correct", feedback: { order: [ITEM_ID] } }),
		},
	};
}

describe.each(copies)("a plugin built with $name", ({ pluginZod }) => {
	const plugin = createPlugin(pluginZod);
	const registry = createQuestionRegistry([plugin]);

	it("really uses another module instance than the SDK does", () => {
		expect(pluginZod.ZodNumber).not.toBe(hostZod.ZodNumber);
		expect(pluginZod.core.$ZodType).not.toBe(hostZod.core.$ZodType);
		// The SDK's schemas come from the instance this file imports as the host's, not from the plugin's.
		expect(resultsBaseShape.version.constructor).toBe(hostZod.ZodNumber);
		expect(plugin.shared.schemas.content.constructor).toBe(pluginZod.ZodObject);
	});

	it("parses content through the registry, with the SDK's transforms applied", () => {
		const sent = { hint: " \n ", items: [{ id: ITEM_ID.toUpperCase(), text: " first\r\nline " }] };

		expect(registry.parseContentInput(TYPE, sent)).toEqual({
			status: "ok",
			value: { hint: "", items: [{ id: ITEM_ID, text: "first\nline" }] },
		});
		expect(registry.readContent(TYPE, 1, sent).status).toBe("ok");
	});

	it("refuses content with the SDK's messages and the plugin's own", () => {
		const issuesOf = (content: unknown) => {
			const parsed = registry.parseContentInput(TYPE, content);
			return parsed.status === "invalid" ? parsed.issues : parsed.status;
		};

		expect(issuesOf({ items: [{ id: ITEM_ID, text: "  " }] })).toEqual(["You must enter the item's text."]);
		expect(issuesOf({ items: [{ id: ITEM_ID, text: 7 }] })).toEqual(["You must enter the item's text."]);
		expect(issuesOf({ items: [{ id: ITEM_ID, text: "x".repeat(21) }] })).toEqual(["An item is too long."]);
		expect(issuesOf({ items: [{ id: "one", text: "a\u0007b" }] })).toEqual([
			"Each id must be a valid UUID.",
			"The text cannot contain control characters.",
		]);
		expect(issuesOf({ hint: 7, items: [] })).toEqual(["The hint must be text.", "An ordering question needs an item."]);
		expect(issuesOf({})).toEqual(["You must give the items."]);
		expect(issuesOf({ items: [{ id: ITEM_ID, text: "a" }, { id: ITEM_ID.toUpperCase(), text: "b" }] })).toEqual([
			"Each item can appear only once.",
		]);
	});

	it("gives error issues with the path from the plugin's schema down into the SDK's", () => {
		const refused = plugin.shared.schemas.content.safeParse({ items: [{ id: ITEM_ID, text: "a" }, { id: "two", text: "" }] });

		expect(refused.success).toBe(false);
		expect(refused.error?.issues.map(({ code, path, message }) => ({ code, path, message }))).toEqual([
			{ code: "invalid_format", path: ["items", 1, "id"], message: "Each id must be a valid UUID." },
			{ code: "custom", path: ["items", 1, "text"], message: "You must enter the item's text." },
		]);
	});

	it("parses and refuses results spread from the SDK's shape", () => {
		const { results } = plugin.shared.schemas;

		expect(results.parse({ ...RESULTS_BASE, right: 1 })).toEqual({ ...RESULTS_BASE, right: 1 });
		const refused = results.safeParse({ ...RESULTS_BASE, sessionId: "none", version: -1, right: "one" });
		expect(refused.error?.issues.map((issue) => issue.path)).toEqual([["sessionId"], ["version"], ["right"]]);
		// Neither copy has a sentence of the SDK's for these, so zod's own must still be more than its bare fallback.
		for (const issue of refused.error?.issues ?? []) {
			expect(issue.message).not.toBe("Invalid input");
		}
	});

	it("parses answers and feedback through unions and enumerations of the SDK's schemas", () => {
		expect(registry.parseAnswer({ type: TYPE, order: [ITEM_ID.toUpperCase()] })).toEqual({
			status: "ok",
			value: { type: TYPE, order: [ITEM_ID] },
		});
		expect(registry.parseAnswer({ type: TYPE, order: null }).status).toBe("ok");
		expect(registry.parseAnswer({ type: TYPE, order: ["one"] }).status).toBe("invalid");
		expect(registry.parseAnswer({ type: TYPE, order: null, extra: 1 }).status).toBe("invalid");
		expect(plugin.shared.schemas.feedback.safeParse({ verdict: "correct", order: [ITEM_ID] }).success).toBe(true);
		expect(plugin.shared.schemas.feedback.safeParse({ verdict: "right", order: [ITEM_ID] }).success).toBe(false);
	});
});
