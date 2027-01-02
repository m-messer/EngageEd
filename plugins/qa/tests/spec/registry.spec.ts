import { createQuestionRegistry } from "@engageed/plugin-sdk";
import { describe, expect, it } from "vitest";
import { QA_TYPE, sharedPlugin } from "../support/plugin.js";

/*
 * F18 "Q&A", api-slot slice: through a registry built from the Q&A plugin
 * alone, as core calls it, stored content reads, an instructor's content
 * parses, and every answer is refused.
 */

const registry = async () => createQuestionRegistry([await sharedPlugin()]);

describe("the Q&A plugin reads content", () => {
	it("reads stored content at version 1", async () => {
		expect((await registry()).readContent(QA_TYPE, 1, {})).toEqual({ status: "ok", value: {} });
	});

	it("refuses a content version the plugin does not have, and stored content with a key", async () => {
		const found = await registry();

		expect(found.readContent(QA_TYPE, 2, {}).status).toBe("invalid");
		expect(found.readContent(QA_TYPE, 0, {}).status).toBe("invalid");
		expect(found.readContent(QA_TYPE, 1, { prompt: "Any questions?" }).status).toBe("invalid");
	});
});

describe("the Q&A plugin parses an instructor's content", () => {
	it("takes an empty object", async () => {
		expect((await registry()).parseContentInput(QA_TYPE, {})).toEqual({ status: "ok", value: {} });
	});

	it("refuses content with a key, and content that is not an object", async () => {
		const found = await registry();

		expect(found.parseContentInput(QA_TYPE, { options: [] }).status).toBe("invalid");
		expect(found.parseContentInput(QA_TYPE, null).status).toBe("invalid");
		expect(found.parseContentInput(QA_TYPE, "").status).toBe("invalid");
	});
});

describe("the Q&A plugin refuses every answer", () => {
	it("refuses an answer of its type, whatever it holds", async () => {
		const found = await registry();

		expect(found.parseAnswer({ type: QA_TYPE }).status).toBe("invalid");
		expect(found.parseAnswer({ type: QA_TYPE, text: "Why is the sky blue?" }).status).toBe("invalid");
		expect(found.parseAnswer({ type: QA_TYPE, optionIds: [] }).status).toBe("invalid");
	});
});
