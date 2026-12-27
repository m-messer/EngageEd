import { describe, expect, it } from "vitest";
import { parseArguments } from "../../src/plugin-command";

// F15, slice checker-settings: how the plugins command reads `--checker
// KEY=value` (ADR-016). The command itself is run in plugins.command.spec.ts.

describe("reading the plugins command's arguments", () => {
	it("gives no settings when none are given", () => {
		expect(parseArguments(["configure", "org.example.tick"])).toEqual({
			name: "configure",
			operands: ["org.example.tick"],
			checkerSettings: undefined,
		});
	});

	it("takes settings on both sides of the file, each value whole from the first equals sign", () => {
		expect(parseArguments(["install", "--checker", "URL=http://c.example.org/?a=b", "-", "--checker", "TOKEN==x="])).toEqual({
			name: "install",
			operands: ["-"],
			checkerSettings: { URL: "http://c.example.org/?a=b", TOKEN: "=x=" },
		});
	});

	it("refuses a setting with no value, naming its key", () => {
		expect(() => parseArguments(["install", "-", "--checker", "TOKEN="])).toThrow("The checker setting TOKEN has no value");
	});

	it("keeps a key that an object would treat specially as a plain key", () => {
		expect(parseArguments(["configure", "x", "--checker", "__proto__=y"]).checkerSettings).toEqual(
			Object.fromEntries([["__proto__", "y"]]),
		);
	});
});
