/**
 * The text two pieces of typed text are compared by: short answers (F16) and
 * audience questions (F18). Pure, and the same in every process.
 */

/** How a caller compares text. */
export interface TextNormalisation {
	/** When true, `Paris` and `paris` are different. */
	caseSensitive: boolean;
	/** When true, `résumé` and `resume` are the same. */
	ignoreAccents: boolean;
	/** When true, the final full stops, exclamation and question marks go, so `Paris.` matches `Paris`. */
	dropFinalMarks: boolean;
}

/** The marks `dropFinalMarks` takes from the end of the text. */
const FINAL_MARKS = new Set([".", "!", "?"]);

/** Unicode's block of combining diacritical marks, which NFD splits from the letters they sit on. */
const COMBINING_MARKS_FIRST = 0x0300;
const COMBINING_MARKS_LAST = 0x036f;

function isWhitespace(character: string): boolean {
	return character.trim() === "";
}

function isCombiningMark(character: string): boolean {
	const codePoint = character.codePointAt(0) ?? 0;
	return codePoint >= COMBINING_MARKS_FIRST && codePoint <= COMBINING_MARKS_LAST;
}

/** Every run of whitespace becomes one space, with none at either end. */
export function collapseWhitespace(text: string): string {
	const words: string[] = [];
	let word = "";
	for (const character of text) {
		if (isWhitespace(character)) {
			if (word !== "") {
				words.push(word);
				word = "";
			}
		} else {
			word += character;
		}
	}
	if (word !== "") {
		words.push(word);
	}
	return words.join(" ");
}

/** Drops the final marks, and any whitespace between or before them. */
function withoutFinalMarks(text: string): string {
	let end = text.length;
	while (end > 0 && (FINAL_MARKS.has(text[end - 1]) || isWhitespace(text[end - 1]))) {
		end--;
	}
	return text.slice(0, end);
}

function withoutAccents(text: string): string {
	let kept = "";
	for (const character of text.normalize("NFD")) {
		if (!isCombiningMark(character)) {
			kept += character;
		}
	}
	return kept.normalize("NFC");
}

/**
 * The text two pieces of text are compared by: NFKC, accents dropped when the
 * caller ignores them, case folded unless it matters, whitespace collapsed,
 * and the final full stops, exclamation and question marks dropped when
 * asked. Folding case names no locale's rules ("und"), so every process
 * gives the same text.
 */
export function normaliseText(text: string, normalisation: TextNormalisation): string {
	let normalised = text.normalize("NFKC");
	if (normalisation.ignoreAccents) {
		normalised = withoutAccents(normalised);
	}
	if (!normalisation.caseSensitive) {
		normalised = normalised.toLocaleLowerCase("und").normalize("NFKC");
	}
	const collapsed = collapseWhitespace(normalised);
	return normalisation.dropFinalMarks ? withoutFinalMarks(collapsed) : collapsed;
}
