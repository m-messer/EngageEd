import { describe, expect, it } from "vitest";
import { collapseWhitespace, normaliseText } from "../../src/normalise.js";

/*
 * F18: the text two answers or two audience questions are compared by, moved
 * here from the short answer plugin (F16) so core can group audience
 * questions with the same rules. Always Unicode NFKC, trimmed and with inner
 * whitespace collapsed to one space. Case counts only when the caller says
 * so, accents only unless it says to ignore them, and the final full stops,
 * exclamation and question marks go only when it asks.
 */

const DEFAULT = { caseSensitive: false, ignoreAccents: false, dropFinalMarks: true };

describe("collapseWhitespace", () => {
	it("makes every run of whitespace one space, with none at either end", () => {
		expect(collapseWhitespace("  carbon \t  dioxide  ")).toBe("carbon dioxide");
		expect(collapseWhitespace(" \t ")).toBe("");
	});
});

describe("normaliseText", () => {
	it("trims and collapses whitespace, tabs and non-breaking spaces included", () => {
		expect(normaliseText("  carbon \t  dioxide  ", DEFAULT)).toBe("carbon dioxide");
	});

	it("drops the final full stops, exclamation and question marks, and the space before them, when asked", () => {
		expect(normaliseText("Paris.", DEFAULT)).toBe("paris");
		expect(normaliseText("Paris ?!", DEFAULT)).toBe("paris");
		expect(normaliseText("Paris...", DEFAULT)).toBe("paris");
	});

	it("keeps the final marks when not asked to drop them", () => {
		expect(normaliseText("Why is entropy ?", { ...DEFAULT, dropFinalMarks: false })).toBe("why is entropy ?");
	});

	it("keeps punctuation that is not at the end", () => {
		expect(normaliseText("St. Paul's", DEFAULT)).toBe("st. paul's");
		expect(normaliseText("H2O,", DEFAULT)).toBe("h2o,");
	});

	it("gives nothing for text of only whitespace and final punctuation", () => {
		expect(normaliseText(" ?! ", DEFAULT)).toBe("");
	});

	it("applies NFKC, so compatibility forms match their plain letters", () => {
		expect(normaliseText("ｐａｒｉｓ", DEFAULT)).toBe("paris");
		expect(normaliseText("ﬁsh", DEFAULT)).toBe("fish");
	});

	it("ignores case unless told case matters", () => {
		expect(normaliseText("PARIS", DEFAULT)).toBe(normaliseText("paris", DEFAULT));
		expect(normaliseText("PARIS", { ...DEFAULT, caseSensitive: true })).toBe("PARIS");
	});

	it("folds case the same whatever the server's locale, so Turkish I is not dotless", () => {
		expect(normaliseText("I", DEFAULT)).toBe("i");
	});

	it("keeps accents unless told to ignore them", () => {
		expect(normaliseText("résumé", DEFAULT)).not.toBe(normaliseText("resume", DEFAULT));
		expect(normaliseText("résumé", { ...DEFAULT, ignoreAccents: true })).toBe("resume");
		expect(normaliseText("Ångström", { caseSensitive: true, ignoreAccents: true, dropFinalMarks: true })).toBe("Angstrom");
	});

	it("matches a composed and a decomposed accent", () => {
		expect(normaliseText("café", DEFAULT)).toBe(normaliseText("café", DEFAULT));
	});

	it("keeps letters that are not a base letter and a combining accent", () => {
		expect(normaliseText("Øresund", { ...DEFAULT, ignoreAccents: true })).toBe("øresund");
	});
});
