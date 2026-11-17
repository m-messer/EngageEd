/**
 * Rules for short single-line text that other people see: titles and display
 * names. Every regex is written with \u escapes so the source shows what it
 * matches.
 */

/** Control characters (C0, DEL, C1) and the Unicode line and paragraph separators. */
const CONTROL_CHARACTERS = /[\p{Cc}\u2028\u2029]/u;

/**
 * The bidirectional embedding, override and isolate controls (LRE, RLE, PDF,
 * LRO, RLO; LRI, RLI, FSI, PDI). They can make text display in a different
 * order from the one it is stored in, so a title or name can disguise itself.
 */
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/u;

/**
 * One character that draws something: not whitespace, not a control or
 * format character (zero-width space, joiners, soft hyphen, BOM...), not a
 * combining mark on its own, not a default-ignorable code point (variation
 * selectors, Hangul fillers) and not the blank Braille pattern U+2800.
 * Format characters are allowed alongside visible ones, so an emoji built
 * with zero-width joiners is fine.
 */
const VISIBLE_CHARACTER = /[^\s\p{Cc}\p{Cf}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/u;

/** True if the text has a control character or a line or paragraph separator. */
export function hasControlCharacters(text: string): boolean {
	return CONTROL_CHARACTERS.test(text);
}

/** True if the text has a bidirectional embedding, override or isolate control. */
export function hasBidiControls(text: string): boolean {
	return BIDI_CONTROLS.test(text);
}

/** True if at least one character of the text is visible; see `VISIBLE_CHARACTER`. */
export function hasVisibleCharacter(text: string): boolean {
	return VISIBLE_CHARACTER.test(text);
}
