const PRINTABLE_MAX_LENGTH = 200;

/**
 * Text from an archive, made safe to print in a terminal or a log. Anything
 * but printable ASCII becomes a question mark, which covers control
 * characters and the ones that reorder text, and long text is cut.
 */
export function printable(text: string): string {
	const start = [...text.slice(0, PRINTABLE_MAX_LENGTH)];
	const safe = start.map((character) => (character >= " " && character <= "~" ? character : "?")).join("");
	return text.length > PRINTABLE_MAX_LENGTH ? `${safe}...` : safe;
}

/** Parses a file's bytes as JSON in UTF-8, or gives undefined, which no JSON text parses to. */
export function parseJson(bytes: Uint8Array): unknown {
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		return undefined;
	}
}
