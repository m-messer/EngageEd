import { createHash } from "node:crypto";
import { vi } from "vitest";
import { createCheckerFacade, type CheckerFacade } from "@engageed/checkers";
import { signedText } from "@engageed/plugin-archive";
import type { PluginManifest } from "@engageed/plugin-sdk";
import { checkersFor, type ServerQuestionPlugin, type ServerRegistry } from "@engageed/plugin-sdk/server";
import { shortPlugin } from "@engageed/plugin-sdk/testing";
import {
	archiveOf,
	manifestOf,
	newPublisher,
	type PluginSource,
	type Publisher,
	signedArchiveOf,
	type TestArchive,
} from "../../../../apps/api/tests/support/plugin-archives.js";
import {
	type ActiveVersion,
	createPluginHost,
	type InstalledPluginSource,
	type PluginHost,
	type StoredCheckerSettings,
} from "../../src/index.js";

export { archiveOf, hasRun, manifestOf, newPublisher, type TestArchive } from "../../../../apps/api/tests/support/plugin-archives.js";

/*
 * F15, slice registry: plugin hosts over installed plugins kept in memory
 * (ADR-016). The archives are real and signed, and their code really runs.
 */

export const TICK = "org.example.tick";
export const TOCK = "org.example.tock";
export const TACK = "org.example.tack";

/** Signs every plugin under org.example, and is trusted unless a test says otherwise. */
export const publisher = newPublisher("example-2026", "org.example");

/** An archive of a small plugin. */
export function pluginArchive(id: string, changes: Partial<PluginSource> = {}, version = "1.0.0"): Promise<TestArchive> {
	return archiveOf({ manifest: manifestOf(id, version), ...changes }, publisher);
}

type TestGlobals = { engageedTestRuns?: string[]; engageedTestGates?: Record<string, Promise<unknown>> };

const testGlobals = globalThis as TestGlobals;

/** How many times code with the label has run in this process. */
export function runsOf(label: string): number {
	return (testGlobals.engageedTestRuns ?? []).filter((run) => run === label).length;
}

/** An archive with more code after its plugin's, signed afresh. An import may stand there, since a module's imports come first wherever they are. */
export async function withMoreCode({ files, label }: TestArchive, code: string): Promise<TestArchive> {
	const plugin = new TextDecoder().decode(files.get("server.mjs"));
	const extended = new Map([...files, ["server.mjs", new TextEncoder().encode(`${plugin}\n${code}\n`)] as const]);
	return { bytes: await signedArchiveOf(extended, publisher), files: extended, label };
}

export type GatedArchive = TestArchive & {
	/** Lets the code finish loading. */
	open: () => void;
	/** Makes the code throw where it waits. */
	fail: (error: Error) => void;
};

/** A plugin whose code waits at its top level until the test lets it go on. */
export async function gatedArchive(id: string, changes: Partial<PluginSource> = {}): Promise<GatedArchive> {
	const archive = await pluginArchive(id, changes);
	let open = (): void => undefined;
	let fail = (_error: Error): void => undefined;
	const gate = new Promise<void>((resolve, reject) => {
		open = resolve;
		fail = reject;
	});
	// A gate that is never waited at must not count as an unhandled failure.
	gate.catch(() => undefined);
	testGlobals.engageedTestGates = { ...testGlobals.engageedTestGates, [archive.label]: gate };
	const waiting = await withMoreCode(archive, `await globalThis.engageedTestGates[${JSON.stringify(archive.label)}];`);
	return { ...waiting, open, fail };
}

/** An enabled installed plugin, as its rows hold it. */
export type InstalledRow = ActiveVersion & { bytes: Uint8Array; checkerSettings: Record<string, string> };

export function rowOf({ bytes, files }: TestArchive): InstalledRow {
	const { id, version } = JSON.parse(new TextDecoder().decode(files.get("manifest.json"))) as PluginManifest;
	return { id, version, signedTextSha256: createHash("sha256").update(signedText(files)).digest("hex"), checkerSettings: {}, bytes };
}

/** The enabled installed plugins, the oldest first, kept in memory for a test to change. */
export class InstalledPlugins implements InstalledPluginSource {
	rows: InstalledRow[];

	constructor(archives: readonly TestArchive[] = []) {
		this.rows = archives.map(rowOf);
	}

	readonly list = vi.fn(async (): Promise<ActiveVersion[]> =>
		this.rows.map(({ id, version, signedTextSha256 }) => ({ id, version, signedTextSha256 })),
	);

	readonly checkerSettings = vi.fn(async (): Promise<Record<string, Record<string, string>>> =>
		Object.fromEntries(this.rows.map(({ id, checkerSettings }) => [id, checkerSettings])),
	);

	readonly archive = vi.fn(async (wanted: ActiveVersion): Promise<Uint8Array | undefined> =>
		this.rows.find(({ id, version }) => id === wanted.id && version === wanted.version)?.bytes,
	);

	/** Replaces every row. */
	set(...archives: TestArchive[]): void {
		this.rows = archives.map(rowOf);
	}

	/** The ids of the archives read so far, in order. */
	archivesRead(): string[] {
		return this.archive.mock.calls.map(([{ id }]) => id);
	}
}

export type TestParts = { checkers: CheckerFacade };

export function buildTestParts(registry: ServerRegistry, storedSettings: StoredCheckerSettings = {}): TestParts {
	return { checkers: createCheckerFacade({ checkers: checkersFor(registry, storedSettings, "check"), timeoutMs: 1000 }) };
}

export type TestHost = { host: PluginHost<TestParts>; logged: string[] };

export function hostOver(
	source: InstalledPluginSource,
	{
		bundled = [shortPlugin],
		publishers = [publisher],
		buildParts = buildTestParts,
		checkerHosts = [],
	}: {
		bundled?: readonly ServerQuestionPlugin[];
		publishers?: readonly Publisher[];
		buildParts?: (registry: ServerRegistry, storedSettings: StoredCheckerSettings) => TestParts;
		/** The hosts a stored checker setting's URL may name, as PLUGIN_CHECKER_HOSTS lists them. */
		checkerHosts?: readonly string[];
	} = {},
): TestHost {
	const logged: string[] = [];
	const host = createPluginHost({
		bundled,
		source,
		trustedKeys: publishers.map(({ trustedKey }) => trustedKey),
		checkerHosts,
		buildParts,
		log: (message) => {
			logged.push(message);
		},
	});
	return { host, logged };
}

/** The ids of the plugins in the host's current snapshot, in order. */
export function idsIn(host: PluginHost<unknown>): string[] {
	return host.current().registry.plugins.map(({ manifest }) => manifest.id);
}

/** Fakes the clocks and timers, and nothing that reading an archive or importing code waits on. */
export function useFakeClock(): void {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
}

/** Waits, without moving a faked clock, until something is true. The test's own time limit ends a wait in vain. */
export async function until(condition: () => boolean): Promise<void> {
	while (!condition()) {
		await new Promise((resolve) => setImmediate(resolve));
	}
}

/** Lets everything that waits on no timer go on. */
export async function settle(): Promise<void> {
	for (let turn = 0; turn < 20; turn += 1) {
		await new Promise((resolve) => setImmediate(resolve));
	}
}
