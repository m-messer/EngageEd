/*
 * The contract's source files are looked up at run time, by path, so that
 * before they exist each test fails on what it checks instead of the file
 * failing to load.
 */

const SOURCE_FILES = {
	normalise: "../../src/normalise.js",
	schemas: "../../src/schemas.js",
};

type SourceFile = keyof typeof SOURCE_FILES;

/**
 * A source file's exports, each looked up only when a test uses it, so a
 * missing file or export fails that test with a message naming it.
 */
export async function sourceFile<Exports extends object>(file: SourceFile): Promise<Exports> {
	const entry = (await import(/* @vite-ignore */ SOURCE_FILES[file]).catch(() => undefined)) as Record<string, unknown> | undefined;
	return new Proxy({} as Exports, {
		get(_target, name) {
			if (name === "then") {
				return undefined;
			}
			if (entry === undefined) {
				throw new Error(`plugins/short-answer/src/${file}.ts does not exist yet`);
			}
			const found = entry[String(name)];
			if (found === undefined) {
				throw new Error(`plugins/short-answer/src/${file}.ts exports no ${String(name)} yet`);
			}
			return found;
		},
	});
}
