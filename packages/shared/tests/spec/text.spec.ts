import { describe, expect, it } from "vitest";
import { collectionTitleSchema } from "../../src/collections.js";
import { displayNameSchema } from "../../src/auth.js";
import { hasBidiControls, hasControlCharacters, hasVisibleCharacter } from "../../src/text.js";

const firstMessage = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
	result.error?.issues[0]?.message;

// Every character below is written as an escape so the test shows what it holds.
const ZERO_WIDTH_SPACE = "\u200B";
const ZWJ = "\u200D";
const FAMILY = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
const BIDI = ["\u202A", "\u202B", "\u202C", "\u202D", "\u202E", "\u2066", "\u2067", "\u2068", "\u2069"];

describe("hasVisibleCharacter", () => {
	it.each([
		["a zero-width space", ZERO_WIDTH_SPACE],
		["zero-width joiners and non-joiners", `${ZWJ}\u200C${ZWJ}`],
		["a byte order mark", "\uFEFF"],
		["a soft hyphen", "\u00AD"],
		["a word joiner", "\u2060"],
		["a combining mark on its own", "\u0301"],
		["a combining grapheme joiner", "\u034F"],
		["a variation selector", "\uFE0F"],
		["a Hangul filler", "\u3164"],
		["a blank Braille pattern", "\u2800"],
		["no-break and ideographic spaces", "\u00A0\u3000"],
		["the empty string", ""],
	])("is false for %s", (_label, text) => {
		expect(hasVisibleCharacter(text)).toBe(false);
	});

	it.each([
		["a letter", "a"],
		["a letter after a zero-width space", `${ZERO_WIDTH_SPACE}a`],
		["an emoji built with zero-width joiners", FAMILY],
		["a letter with a combining accent", "e\u0301"],
		["a CJK character", "\u6F22"],
		["a digit", "7"],
	])("is true for %s", (_label, text) => {
		expect(hasVisibleCharacter(text)).toBe(true);
	});
});

describe("hasBidiControls and hasControlCharacters", () => {
	it.each(BIDI)("finds the bidi control U+%s", (control) => {
		expect(hasBidiControls(`abc${control}def`)).toBe(true);
	});

	it("leaves the zero-width joiner and the direction marks alone", () => {
		expect(hasBidiControls(`${FAMILY}\u200E\u200F`)).toBe(false);
	});

	it("finds controls and line separators", () => {
		for (const text of ["a\nb", "a\u0000", "a\u0085", "a\u2028b", "a\u2029b"]) {
			expect(hasControlCharacters(text)).toBe(true);
		}
		expect(hasControlCharacters(FAMILY)).toBe(false);
	});
});

describe.each([
	{
		name: "collectionTitleSchema",
		schema: collectionTitleSchema,
		empty: "You must enter a title.",
		invisible: "The title must contain at least one visible character.",
		bidi: "The title cannot contain text-direction control characters.",
	},
	{
		name: "displayNameSchema",
		schema: displayNameSchema,
		empty: "You must enter your name.",
		invisible: "Your name must contain at least one visible character.",
		bidi: "Your name cannot contain text-direction control characters.",
	},
])("$name text rules", ({ schema, empty, invisible, bidi }) => {
	it("refuses text made only of invisible characters", () => {
		for (const text of [ZERO_WIDTH_SPACE, ` ${ZERO_WIDTH_SPACE}${ZWJ} `, "\u3164", "\u2800\u2800", "\u0301"]) {
			expect(firstMessage(schema.safeParse(text))).toBe(invisible);
		}
	});

	it("still asks for text when there is only whitespace", () => {
		expect(firstMessage(schema.safeParse("   "))).toBe(empty);
	});

	it.each(BIDI)("refuses the bidi control %j even next to visible text", (control) => {
		expect(firstMessage(schema.safeParse(`Week${control}1`))).toBe(bidi);
		expect(firstMessage(schema.safeParse(control))).toBe(bidi);
	});

	it("accepts emoji with zero-width joiners, accents and non-Latin scripts", () => {
		for (const text of [FAMILY, `Team ${FAMILY}`, "Caf\u00E9 e\u0301", "\u6F22\u5B57", "\u0645\u0631\u062D\u0628\u0627"]) {
			expect(schema.parse(text)).toBe(text);
		}
	});
});
