import { describe, expect, it } from "vitest";
import type * as Source from "../../src/normalise.js";
import { sourceFile } from "../support/source.js";

const normalise = await sourceFile<typeof Source>("normalise");

/*
 * F16 (AC5): two answers match when their normalised texts are equal. Always:
 * Unicode NFKC, trimmed, inner whitespace collapsed to one space and the
 * final full stops, exclamation and question marks dropped. Case counts only
 * when the question says so, and accents only unless it says to ignore them.
 */

const DEFAULT = { caseSensitive: false, ignoreAccents: false };

describe("normaliseShortAnswer", () => {
	it("trims and collapses whitespace, tabs and non-breaking spaces included", () => {
		expect(normalise.normaliseShortAnswer("  carbon \t  dioxide  ", DEFAULT)).toBe("carbon dioxide");
	});

	it("drops the final full stops, exclamation and question marks, and the space before them", () => {
		expect(normalise.normaliseShortAnswer("Paris.", DEFAULT)).toBe("paris");
		expect(normalise.normaliseShortAnswer("Paris ?!", DEFAULT)).toBe("paris");
		expect(normalise.normaliseShortAnswer("Paris...", DEFAULT)).toBe("paris");
	});

	it("keeps punctuation that is not at the end", () => {
		expect(normalise.normaliseShortAnswer("St. Paul's", DEFAULT)).toBe("st. paul's");
		expect(normalise.normaliseShortAnswer("H2O,", DEFAULT)).toBe("h2o,");
	});

	it("gives nothing for an answer of only whitespace and final punctuation", () => {
		expect(normalise.normaliseShortAnswer(" ?! ", DEFAULT)).toBe("");
	});

	it("applies NFKC, so compatibility forms match their plain letters", () => {
		expect(normalise.normaliseShortAnswer("ｐａｒｉｓ", DEFAULT)).toBe("paris");
		expect(normalise.normaliseShortAnswer("ﬁsh", DEFAULT)).toBe("fish");
	});

	it("ignores case unless the question says case matters", () => {
		expect(normalise.normaliseShortAnswer("PARIS", DEFAULT)).toBe(normalise.normaliseShortAnswer("paris", DEFAULT));
		expect(normalise.normaliseShortAnswer("PARIS", { ...DEFAULT, caseSensitive: true })).toBe("PARIS");
	});

	it("folds case the same whatever the server's locale, so Turkish I is not dotless", () => {
		expect(normalise.normaliseShortAnswer("I", DEFAULT)).toBe("i");
	});

	it("keeps accents unless the question says to ignore them", () => {
		expect(normalise.normaliseShortAnswer("résumé", DEFAULT)).not.toBe(normalise.normaliseShortAnswer("resume", DEFAULT));
		expect(normalise.normaliseShortAnswer("résumé", { ...DEFAULT, ignoreAccents: true })).toBe("resume");
		expect(normalise.normaliseShortAnswer("Ångström", { caseSensitive: true, ignoreAccents: true })).toBe("Angstrom");
	});

	it("matches a composed and a decomposed accent", () => {
		expect(normalise.normaliseShortAnswer("café", DEFAULT)).toBe(normalise.normaliseShortAnswer("café", DEFAULT));
	});

	it("keeps letters that are not a base letter and a combining accent", () => {
		expect(normalise.normaliseShortAnswer("Øresund", { ...DEFAULT, ignoreAccents: true })).toBe("øresund");
	});
});
