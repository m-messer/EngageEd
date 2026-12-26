import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * F14, slice retire-unions (M2): core knows no question type by name. Every
 * type reaches the packages and the apps through this list and the plugin
 * registry, so no source file under packages/{shared,checkers,plugin-sdk,db}/src
 * or apps/<app>/src names a first-party type, in code, strings or comments.
 *
 * A first-party type name is any spelling of the three first-party types:
 * mcq (MCQ, Mcq...), mathsExpression (MathsExpression, maths-expression,
 * MATHS_EXPRESSION, maths expression...) and stack where it means the type
 * (STACK, stackAnswer, StackResults, "stack"), but not the English word
 * stack (the compose stack, an error's stack).
 *
 * The one exception is the declaration of FIRST_PARTY_TYPES in the plugin
 * SDK's manifest module, which maps each first-party id to the short type its
 * questions were stored under (ADR-010, ADR-015). The SDK's testing entry is
 * scanned too: its fixture of a third-party plugin that claims a first-party
 * type, to prove the registry refuses it (R2, R7), takes that type from
 * FIRST_PARTY_TYPES and never spells it.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = join(here, "../../../..");

const SCANNED_ROOTS = [
	"packages/shared/src",
	"packages/checkers/src",
	"packages/plugin-sdk/src",
	"packages/db/src",
	...readdirSync(join(repositoryRoot, "apps"))
		.filter((app) => existsSync(join(repositoryRoot, "apps", app, "src")))
		.map((app) => `apps/${app}/src`),
];

/** Text files only: an image cannot name a type. */
const TEXT_FILE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".vue", ".json", ".scss", ".css", ".html", ".md", ".svg"];

const MANIFEST_MODULE = "packages/plugin-sdk/src/manifest.ts";

/** Each rule is one way of spelling a first-party type. */
const TYPE_NAME_RULES: { name: string; pattern: RegExp }[] = [
	{ name: "mcq in any letter case", pattern: /mcq/gi },
	{ name: "maths expression in any spelling", pattern: /maths[\s_-]*expression/gi },
	{ name: "STACK in capitals", pattern: /(?<![A-Za-z])STACK(?![a-z])/g },
	{ name: "stack starting a camelCase name", pattern: /(?<![A-Za-z])stack(?=[A-Z_])/g },
	{ name: "Stack inside or starting a PascalCase name", pattern: /(?<=[a-z])Stack|(?<![A-Za-z])Stack(?=[A-Z])/g },
	{ name: "stack as a quoted string", pattern: /(["'`])stack\1/g },
];

interface TypeNameHit {
	path: string;
	line: number;
	rule: string;
	text: string;
}

function sourceFiles(root: string): string[] {
	const absolute = join(repositoryRoot, root);
	if (!existsSync(absolute)) {
		return [];
	}
	const found: string[] = [];
	const visit = (directory: string) => {
		for (const entry of readdirSync(directory)) {
			const path = join(directory, entry);
			if (statSync(path).isDirectory()) {
				visit(path);
			} else {
				found.push(relative(repositoryRoot, path).split("\\").join("/"));
			}
		}
	};
	visit(absolute);
	return found;
}

/** The manifest module with the FIRST_PARTY_TYPES declaration blanked out, keeping its line breaks so hits keep their line numbers. */
function withoutFirstPartyTypes(source: string): string {
	return source.replace(/export const FIRST_PARTY_TYPES\b[^=]*=\s*\{[^}]*\}/, (declaration) => declaration.replace(/[^\n]/g, " "));
}

function typeNameHits(path: string, source: string): TypeNameHit[] {
	const hits: TypeNameHit[] = [];
	source.split("\n").forEach((text, index) => {
		for (const rule of TYPE_NAME_RULES) {
			if (text.match(rule.pattern) !== null) {
				hits.push({ path, line: index + 1, rule: rule.name, text: text.trim() });
			}
		}
	});
	return hits;
}

function scannedFiles(): string[] {
	return SCANNED_ROOTS.flatMap(sourceFiles).filter((path) => TEXT_FILE_EXTENSIONS.includes(extname(path)));
}

describe("the type-name scan (M2)", () => {
	it("scans the shared, checkers, plugin SDK and db sources and every app's", () => {
		const files = scannedFiles();

		for (const root of ["packages/shared/src", "packages/checkers/src", "packages/plugin-sdk/src", "packages/db/src", "apps/api/src", "apps/web/src", "apps/worker/src"]) {
			expect(files.some((path) => path.startsWith(`${root}/`)), root).toBe(true);
		}
	});

	it("recognises each spelling of a first-party type and leaves the English word stack alone", () => {
		const flagged = [
			"mcq",
			"McqResults",
			"MCQ option",
			"mathsExpression",
			"MathsExpressionAnswer",
			"maths-expression",
			"CHECKER_MATHS_EXPRESSION_URL",
			"the maths expression checker",
			"STACK's answer test",
			"CHECKER_STACK_URL",
			"stackAnswerSchema",
			"StackResults",
			"isStack",
			'type: "stack"',
		];
		const ignored = ["the compose stack", "error.stack", "its stack frames", "Inside the stack, compose sets them"];

		expect(flagged.filter((text) => typeNameHits("sample", text).length === 0)).toEqual([]);
		expect(ignored.filter((text) => typeNameHits("sample", text).length > 0)).toEqual([]);
	});

	it("exempts the FIRST_PARTY_TYPES declaration, which still exists", () => {
		const manifest = readFileSync(join(repositoryRoot, MANIFEST_MODULE), "utf8");

		expect(manifest).toMatch(/export const FIRST_PARTY_TYPES\b/);
		expect(typeNameHits(MANIFEST_MODULE, withoutFirstPartyTypes(manifest))).toEqual([]);
	});

	it("finds no first-party type name anywhere else in core's sources", () => {
		const hits = scannedFiles().flatMap((path) => {
			const source = readFileSync(join(repositoryRoot, path), "utf8");
			return typeNameHits(path, path === MANIFEST_MODULE ? withoutFirstPartyTypes(source) : source);
		});

		expect(hits.map((hit) => `${hit.path}:${hit.line} (${hit.rule}): ${hit.text}`)).toEqual([]);
	});
});
