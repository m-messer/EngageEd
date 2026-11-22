import { describe, expect, it } from "vitest";
import { highlightCode } from "@/content/highlighter";

// Authors often name a fence by a language's short name or file extension.

describe("highlightCode's language names", () => {
	it.each([
		["py", "print(1)"],
		["js", "let total = 1;"],
		["ts", "let total: number = 1;"],
		["c++", "int main() {}"],
		["c#", "var total = 1;"],
		["sh", "echo hello"],
		["Python", "print(1)"],
	])("highlights a fence named %s", async (language, code) => {
		expect(await highlightCode(code, language)).toContain("shiki");
	});
});
