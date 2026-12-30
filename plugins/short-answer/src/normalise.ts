/** How a question compares typed answers: its two matching options. */
export interface ShortAnswerMatching {
	/** When true, `Paris` and `paris` are different answers. */
	caseSensitive: boolean;
	/** When true, `résumé` and `resume` are the same answer. */
	ignoreAccents: boolean;
}

/** The marks dropped from the end of an answer, so `Paris.` matches `Paris`. */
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
function dropFinalMarks(text: string): string {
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
 * The text two answers are compared by (F16): NFKC, accents dropped when the
 * question ignores them, case folded unless it matters, whitespace collapsed
 * and the final full stops, exclamation and question marks dropped. Folding
 * case names no locale's rules ("und"), so every process gives the same text.
 * Pure: the summariser, the feedbacker and the input schema all use it.
 */
export function normaliseShortAnswer(text: string, matching: ShortAnswerMatching): string {
	let normalised = text.normalize("NFKC");
	if (matching.ignoreAccents) {
		normalised = withoutAccents(normalised);
	}
	if (!matching.caseSensitive) {
		normalised = normalised.toLocaleLowerCase("und").normalize("NFKC");
	}
	return dropFinalMarks(collapseWhitespace(normalised));
}
