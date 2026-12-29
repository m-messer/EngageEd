import { EventEmitter } from "node:events";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SHORT_TYPE } from "@engageed/plugin-sdk/testing";
import type { PluginHost } from "../../src/index.js";
import { PLUGIN_LOAD_RETRY_MS, PLUGIN_LOAD_TIMEOUT_MS } from "../../src/host.js";
import { gatedArchive, hostOver, idsIn, InstalledPlugins, pluginArchive, runsOf, settle, TICK, TOCK, until, useFakeClock } from "../support/plugins.js";

/*
 * F15, slice registry: what a process that runs for months keeps (ADR-016).
 * An old snapshot goes once the last work on it has ended, whatever that work
 * left behind, and loads that hang or are replaced do not pile up.
 */

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

async function isCollected(reference: WeakRef<object>): Promise<boolean> {
	for (let attempt = 0; attempt < 20 && reference.deref() !== undefined; attempt += 1) {
		// A reference looked at stays alive until the turn ends.
		await settle();
		collectGarbage();
	}
	return reference.deref() === undefined;
}

/** Refers to the snapshot without a local variable that would keep it. */
function weaklyCurrent(host: PluginHost<unknown>): WeakRef<object> {
	return new WeakRef(host.current());
}

afterEach(() => {
	vi.useRealTimers();
});

describe("an old snapshot", () => {
	it("is kept while work runs on it, and goes when that ends, though the work left a timer behind", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK)]);
		const { host } = hostOver(installed);
		await host.refresh();
		const old = weaklyCurrent(host);
		let finish = (): void => undefined;
		let leftBehind: NodeJS.Timeout | undefined;
		const work = host.run(async () => {
			leftBehind = setInterval(() => undefined, 60_000);
			await new Promise<void>((resolve) => {
				finish = resolve;
			});
		});
		installed.set();
		await host.refresh();
		expect(await isCollected(old)).toBe(false);

		finish();
		await work;

		expect(await isCollected(old)).toBe(true);
		clearInterval(leftBehind);
	});

	it("is not kept by a load that hangs, though it was the work on it that asked for the refresh", async () => {
		useFakeClock();
		const hung = await gatedArchive(TICK);
		const installed = new InstalledPlugins();
		const { host } = hostOver(installed);
		const old = weaklyCurrent(host);
		installed.set(hung);

		// Not a promise, so the run itself cannot tell when it is over.
		let refreshed: Promise<void> | undefined;
		host.run(() => {
			refreshed = host.refresh();
		});
		await until(() => runsOf(hung.label) === 1);
		await vi.advanceTimersByTimeAsync(PLUGIN_LOAD_TIMEOUT_MS);
		await refreshed;
		refreshed = undefined;

		expect(await isCollected(old)).toBe(true);
	});
});

describe("work that has ended", () => {
	it("leaves nothing on its snapshot, so work started from what it left behind gets the newest", async () => {
		const installed = new InstalledPlugins();
		const { host } = hostOver(installed);
		let wake = (): void => undefined;
		const woken = new Promise<void>((resolve) => {
			wake = resolve;
		});
		let leftBehind: Promise<string[][]> | undefined;
		await host.run(async () => {
			leftBehind = woken.then(() => [idsIn(host), host.run(() => idsIn(host))]);
		});
		installed.set(await pluginArchive(TICK));
		await host.refresh();

		wake();

		expect(await leftBehind).toEqual([
			[SHORT_TYPE, TICK],
			[SHORT_TYPE, TICK],
		]);
	});

	it("that gave no promise keeps its snapshot in what it started, as a request does", async () => {
		const installed = new InstalledPlugins();
		const { host } = hostOver(installed);
		const request = new EventEmitter();
		let seen: Promise<string[]> | undefined;
		host.run(() => {
			seen = new Promise((resolve) => {
				setImmediate(() => request.emit("end"));
				request.once("end", () => setTimeout(() => resolve(idsIn(host)), 50));
			});
		});
		installed.set(await pluginArchive(TICK));
		await host.refresh();

		expect(await seen).toEqual([SHORT_TYPE]);
	});
});

describe("a load that hangs", () => {
	it("is not read or started again when its plugin is disabled and enabled, however often", async () => {
		useFakeClock();
		const hung = await gatedArchive(TICK);
		const installed = new InstalledPlugins([hung]);
		const { host } = hostOver(installed);
		const refreshed = host.refresh();
		await until(() => runsOf(hung.label) === 1);
		await vi.advanceTimersByTimeAsync(PLUGIN_LOAD_TIMEOUT_MS);
		await refreshed;

		for (let time = 0; time < 3; time += 1) {
			installed.set();
			await host.refresh();
			await vi.advanceTimersByTimeAsync(PLUGIN_LOAD_RETRY_MS);
			installed.set(hung);
			await host.refresh();
		}
		expect(installed.archivesRead()).toEqual([TICK]);

		hung.open();
		await settle();
		await host.refresh();
		expect(idsIn(host)).toEqual([SHORT_TYPE, TICK]);
	});

	it("leaves no timer behind", async () => {
		useFakeClock();
		const { host } = hostOver(new InstalledPlugins([await pluginArchive(TICK), await pluginArchive(TOCK, { server: "throw null;" })]));

		await host.refresh();

		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("a load that failed", () => {
	it("is forgotten once its plugin is no longer enabled, so enabling it again tries it at once", async () => {
		const broken = await pluginArchive(TICK, { server: "throw null;" });
		const installed = new InstalledPlugins([broken]);
		const { host } = hostOver(installed);
		await host.refresh();

		installed.set();
		await host.refresh();
		installed.set(broken);
		await host.refresh();

		expect(installed.archivesRead()).toEqual([TICK, TICK]);
	});
});

describe("a plugin's id in the log", () => {
	it("cannot break the line, whatever was written into the table", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK)]);
		installed.rows = [{ ...installed.rows[0], id: "org.example\nforged line" }];
		const { host, logged } = hostOver(installed);

		await host.refresh();

		expect(logged).toHaveLength(1);
		expect(logged[0].split("\n")).toHaveLength(1);
	});
});
