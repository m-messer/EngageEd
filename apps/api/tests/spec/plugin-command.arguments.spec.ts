import { describe, expect, it } from "vitest";
import { combineCheckerSettings, parseArguments, parseCheckerFile } from "../../src/plugin-command";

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

// F15, slice checker-settings, review finding 2: secret settings come from a
// file, `--checker-file <path>`, so that no argument holds them (ADR-016).

describe("reading --checker-file", () => {
	it("gives the file, on either side of the id, beside settings given as arguments", () => {
		expect(parseArguments(["configure", "--checker-file", "tick.env", "org.example.tick", "--checker", "LABEL=strict"])).toEqual({
			name: "configure",
			operands: ["org.example.tick"],
			checkerSettings: { LABEL: "strict" },
			checkerFile: "tick.env",
		});
	});

	it("gives no file when none is given", () => {
		expect(parseArguments(["configure", "org.example.tick"]).checkerFile).toBeUndefined();
	});

	it("refuses --checker-file with nothing after it", () => {
		expect(() => parseArguments(["configure", "org.example.tick", "--checker-file"])).toThrow("--checker-file needs a file after it");
	});

	it("refuses a second --checker-file", () => {
		expect(() => parseArguments(["configure", "x", "--checker-file", "a.env", "--checker-file", "b.env"])).toThrow(
			"--checker-file is given twice",
		);
	});
});

describe("reading a checker settings file", () => {
	it("reads a KEY=value line each, skipping blank lines and lines that start with #, and trimming spaces around key and value", () => {
		const text = ["URL=http://c.example.org/?a=b", "", "   ", "# the token", "   # indented", "  TOKEN = s3cret=x  \r", "LABEL=a#b"].join("\n");

		expect(parseCheckerFile(text)).toEqual({ URL: "http://c.example.org/?a=b", TOKEN: "s3cret=x", LABEL: "a#b" });
	});

	it("keeps quotes as part of the value", () => {
		expect(parseCheckerFile('TOKEN="s3cret"\n')).toEqual({ TOKEN: '"s3cret"' });
	});

	it("gives no settings for a file with none", () => {
		expect(parseCheckerFile("# nothing yet\n\n")).toEqual({});
	});

	it.each([
		["no equals sign", "s3cret-value"],
		["no key", "=s3cret-value"],
		["only spaces before the equals sign", "  =s3cret-value"],
	])("refuses a line with %s by its number, without repeating it", (_what, line) => {
		const refusal = refusalOf(() => parseCheckerFile(`URL=http://c.example.org\n${line}\n`));

		expect(refusal).toContain("line 2");
		expect(refusal).toContain("KEY=value");
		expect(refusal).not.toContain("s3cret-value");
	});

	it("refuses a key with no value, naming the key and its line", () => {
		const refusal = refusalOf(() => parseCheckerFile("TOKEN=   \n"));

		expect(refusal).toContain("TOKEN");
		expect(refusal).toContain("line 1");
		expect(refusal).toContain("no value");
	});

	it("refuses a key given twice, naming the key and neither value", () => {
		const refusal = refusalOf(() => parseCheckerFile("TOKEN=first-s3cret\nTOKEN=second-s3cret\n"));

		expect(refusal).toContain("TOKEN");
		expect(refusal).toContain("twice");
		expect(refusal).not.toContain("first-s3cret");
		expect(refusal).not.toContain("second-s3cret");
	});

	it("keeps a key that an object would treat specially as a plain key", () => {
		expect(parseCheckerFile("__proto__=y")).toEqual(Object.fromEntries([["__proto__", "y"]]));
	});
});

describe("putting settings from a file beside those given as arguments", () => {
	it("gives both together", () => {
		expect(combineCheckerSettings({ LABEL: "strict" }, { TOKEN: "s3cret" })).toEqual({ LABEL: "strict", TOKEN: "s3cret" });
	});

	it("gives either alone, and none when neither is given", () => {
		expect(combineCheckerSettings(undefined, { TOKEN: "s3cret" })).toEqual({ TOKEN: "s3cret" });
		expect(combineCheckerSettings({ LABEL: "strict" }, undefined)).toEqual({ LABEL: "strict" });
		expect(combineCheckerSettings(undefined, undefined)).toBeUndefined();
	});

	it("counts an empty file as settings given, so that configure clears them", () => {
		expect(combineCheckerSettings(undefined, {})).toEqual({});
	});

	it("refuses a key given both ways, naming the key and neither value", () => {
		const refusal = refusalOf(() => combineCheckerSettings({ TOKEN: "argument-s3cret" }, { TOKEN: "file-s3cret" }));

		expect(refusal).toContain("TOKEN");
		expect(refusal).toContain("twice");
		expect(refusal).not.toContain("argument-s3cret");
		expect(refusal).not.toContain("file-s3cret");
	});
});

/** The message of what the action throws. */
function refusalOf(action: () => unknown): string {
	try {
		action();
	} catch (error) {
		return (error as Error).message;
	}
	return expect.fail("nothing was refused");
}
