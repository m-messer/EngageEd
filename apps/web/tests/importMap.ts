import { createHash } from "node:crypto";

/*
 * F15, slice host-modules: reading the import map that points each module the
 * host gives an installed plugin at its file under /plugin-host/ (ADR-016).
 */

const OPENING = '<script type="importmap">';
const CLOSING = "</script>";

/** The import maps in a page, each as the exact text between its tags. */
export function importMapsOf(html: string): string[] {
	const maps: string[] = [];
	let from = html.indexOf(OPENING);
	while (from !== -1) {
		const start = from + OPENING.length;
		const end = html.indexOf(CLOSING, start);
		if (end === -1) {
			break;
		}
		maps.push(html.slice(start, end));
		from = html.indexOf(OPENING, end);
	}
	return maps;
}

/** Where in a page its first import map starts, or -1. */
export function importMapPosition(html: string): number {
	return html.indexOf(OPENING);
}

/** The page with its import maps taken out, tags and all. */
export function withoutImportMaps(html: string): string {
	let rest = html;
	for (const map of importMapsOf(html)) {
		rest = rest.replace(`${OPENING}${map}${CLOSING}`, "");
	}
	return rest;
}

/** The CSP source that allows an inline script with exactly this text. */
export function scriptHashSource(text: string): string {
	return `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;
}

/** The path the import map gives each specifier. */
export function importMapTargets(map: string): Record<string, string> {
	const parsed = JSON.parse(map) as { imports?: Record<string, string> };
	return parsed.imports ?? {};
}
