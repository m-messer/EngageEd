import type { HighlighterCore } from "shiki/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A lazy load that fails, say on a dropped connection, must not stay failed
// for the life of the page: the next block that asks loads it again.

beforeEach(() => {
	vi.resetModules();
});

afterEach(() => {
	vi.doUnmock("shiki/core");
});

async function importHighlighter() {
	return (await import("@/content/highlighter")).highlightCode;
}

describe("loading the highlighter", () => {
	it("tries again on a later block after the highlighter failed to load", async () => {
		vi.doMock("shiki/core", async (importOriginal) => {
			const original = await importOriginal<typeof import("shiki/core")>();
			return {
				...original,
				createHighlighterCore: vi.fn(original.createHighlighterCore).mockRejectedValueOnce(new Error("chunk failed to load")),
			};
		});
		const highlightCode = await importHighlighter();

		await expect(highlightCode("print(1)", "python")).rejects.toThrow("chunk failed to load");
		expect(await highlightCode("print(1)", "python")).toContain("shiki");
	});

	it("tries again on a later block after a language failed to load", async () => {
		vi.doMock("shiki/core", async (importOriginal) => {
			const original = await importOriginal<typeof import("shiki/core")>();
			return {
				...original,
				createHighlighterCore: vi.fn(async (...options: Parameters<typeof original.createHighlighterCore>): Promise<HighlighterCore> => {
					const core = await original.createHighlighterCore(...options);
					const loadLanguage = core.loadLanguage.bind(core);
					core.loadLanguage = vi.fn(loadLanguage).mockRejectedValueOnce(new Error("chunk failed to load"));
					return core;
				}),
			};
		});
		const highlightCode = await importHighlighter();

		await expect(highlightCode("print(1)", "python")).rejects.toThrow("chunk failed to load");
		expect(await highlightCode("print(1)", "python")).toContain("shiki");
	});
});
