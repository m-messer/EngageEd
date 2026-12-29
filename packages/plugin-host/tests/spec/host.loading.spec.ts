import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SHORT_TYPE } from "@engageed/plugin-sdk/testing";
import { PLUGIN_LOAD_RETRY_MS, PLUGIN_LOAD_TIMEOUT_MS } from "../../src/host.js";
import { gatedArchive, hostOver, idsIn, InstalledPlugins, pluginArchive, runsOf, settle, TACK, type TestArchive, TICK, TOCK, until, useFakeClock } from "../support/plugins.js";

/*
 * F15, slice registry: a plugin whose code is slow to load, never finishes
 * or fails (ADR-016), criterion S5. It must hold up neither the start nor the
 * other plugins, and its code must not be run again and again.
 */

beforeEach(() => {
	useFakeClock();
});

afterEach(() => {
	vi.useRealTimers();
});

/** Waits until the code of every archive has run, and all that has nothing more to wait for has finished loading. */
async function allRun(archives: readonly TestArchive[]): Promise<void> {
	await until(() => archives.every(({ label }) => runsOf(label) === 1));
	await settle();
}

/** A host over the archives whose first refresh has given up on those that hang. */
async function hostAfterTimeLimit(archives: readonly TestArchive[]) {
	const installed = new InstalledPlugins(archives);
	const testHost = hostOver(installed);
	const refreshed = testHost.host.refresh();
	await allRun(archives);
	await vi.advanceTimersByTimeAsync(PLUGIN_LOAD_TIMEOUT_MS);
	await refreshed;
	return { ...testHost, installed };
}

describe("a plugin that does not finish loading", () => {
	it("is left out and logged once the time limit has passed, and not before", async () => {
		const hung = await gatedArchive(TICK);
		const fine = await pluginArchive(TOCK);
		const { host, logged } = hostOver(new InstalledPlugins([hung, fine]));
		let ended = false;
		const refreshed = host.refresh().then(() => {
			ended = true;
		});
		await allRun([hung, fine]);

		await vi.advanceTimersByTimeAsync(PLUGIN_LOAD_TIMEOUT_MS - 1);
		await settle();
		expect(ended).toBe(false);

		await vi.advanceTimersByTimeAsync(1);
		await refreshed;
		expect(idsIn(host)).toEqual([SHORT_TYPE, TOCK]);
		expect(logged).toHaveLength(1);
		expect(logged[0]).toContain(TICK);
	});

	it("costs the time limit once however many there are", async () => {
		const archives = [await gatedArchive(TICK), await gatedArchive(TOCK), await gatedArchive(TACK)];
		const { host, logged } = hostOver(new InstalledPlugins(archives));
		const refreshed = host.refresh();
		await allRun(archives);

		await vi.advanceTimersByTimeAsync(PLUGIN_LOAD_TIMEOUT_MS);
		await refreshed;

		expect(logged).toHaveLength(3);
	});

	it("is neither waited for, run nor logged again at later refreshes, even long after", async () => {
		const hung = await gatedArchive(TICK);
		const { host, logged, installed } = await hostAfterTimeLimit([hung]);

		installed.set(hung, await pluginArchive(TOCK));
		await host.refresh();
		await vi.advanceTimersByTimeAsync(PLUGIN_LOAD_RETRY_MS);
		await host.refresh();

		expect(idsIn(host)).toEqual([SHORT_TYPE, TOCK]);
		expect(runsOf(hung.label)).toBe(1);
		expect(logged).toHaveLength(1);
	});

	it("is added, in its place, at the next refresh once it does finish", async () => {
		const hung = await gatedArchive(TICK);
		const { host } = await hostAfterTimeLimit([hung, await pluginArchive(TOCK)]);
		expect(idsIn(host)).toEqual([SHORT_TYPE, TOCK]);

		hung.open();
		await settle();
		await host.refresh();

		expect(idsIn(host)).toEqual([SHORT_TYPE, TICK, TOCK]);
		expect(runsOf(hung.label)).toBe(1);
	});

	it("takes its place back from a later one that clashes with it", async () => {
		const hung = await gatedArchive(TICK, { envName: "TICK" });
		const { host } = await hostAfterTimeLimit([hung, await pluginArchive(TOCK, { envName: "TICK" })]);
		expect(idsIn(host)).toEqual([SHORT_TYPE, TOCK]);

		hung.open();
		await settle();
		await host.refresh();

		expect(idsIn(host)).toEqual([SHORT_TYPE, TICK]);
	});

	it("may still fail later, which stops nothing and is logged without its words", async () => {
		const hung = await gatedArchive(TICK);
		const { host, logged } = await hostAfterTimeLimit([hung]);

		hung.fail(new Error("words of its own"));
		await settle();
		await host.refresh();

		expect(idsIn(host)).toEqual([SHORT_TYPE]);
		expect(logged.join("\n")).not.toContain("words of its own");
	});
});

describe("a plugin that failed to load", () => {
	it("is left alone for a while, then tried again and added when it loads", async () => {
		const tick = await pluginArchive(TICK);
		const installed = new InstalledPlugins([tick]);
		const [row] = installed.rows;
		installed.rows = [{ ...row, bytes: new TextEncoder().encode("damaged") }];
		const { host, logged } = hostOver(installed);
		await host.refresh();
		installed.rows = [row];

		await vi.advanceTimersByTimeAsync(PLUGIN_LOAD_RETRY_MS - 1);
		await host.refresh();
		expect(installed.archivesRead()).toEqual([TICK]);

		await vi.advanceTimersByTimeAsync(1);
		await host.refresh();
		expect(installed.archivesRead()).toEqual([TICK, TICK]);
		expect(idsIn(host)).toEqual([SHORT_TYPE, TICK]);
		expect(logged).toHaveLength(1);
	});

	it("is not logged again when it fails the same way again", async () => {
		const broken = await pluginArchive(TICK, { server: "throw null;" });
		const { host, logged } = hostOver(new InstalledPlugins([broken]));
		await host.refresh();

		for (let attempt = 0; attempt < 3; attempt += 1) {
			await vi.advanceTimersByTimeAsync(PLUGIN_LOAD_RETRY_MS);
			await host.refresh();
		}

		expect(logged).toHaveLength(1);
		expect(runsOf(broken.label)).toBe(1);
	});

	it("is tried at once when its files change", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK, { server: "throw null;" })]);
		const { host } = hostOver(installed);
		await host.refresh();

		installed.set(await pluginArchive(TICK));
		await host.refresh();

		expect(idsIn(host)).toEqual([SHORT_TYPE, TICK]);
	});
});

describe("a plugin that loaded", () => {
	it("is not read again, however long it stays installed", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK)]);
		const { host } = hostOver(installed);
		await host.refresh();

		await vi.advanceTimersByTimeAsync(2 * PLUGIN_LOAD_RETRY_MS);
		await host.refresh();

		expect(installed.archivesRead()).toEqual([TICK]);
	});
});
