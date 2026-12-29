import { describe, expect, it } from "vitest";
import { SHORT_TYPE } from "@engageed/plugin-sdk/testing";
import { hostOver, idsIn, InstalledPlugins, pluginArchive, settle, TICK, TOCK, until } from "../support/plugins.js";

/*
 * F15, slice registry: refreshes that overlap a change, each other or an
 * outage of Postgres (ADR-016).
 */

/** Holds the next read of the list back after it has read, as a slow answer from Postgres would be. */
function holdNextList(installed: InstalledPlugins): { release: () => void } {
	let release = (): void => undefined;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const list = installed.list.getMockImplementation();
	installed.list.mockImplementationOnce(async () => {
		const rows = (await list?.()) ?? [];
		await held;
		return rows;
	});
	return { release };
}

describe("refreshes that overlap", () => {
	it("do not miss a change committed after the one that is running had read", async () => {
		const tick = await pluginArchive(TICK);
		const installed = new InstalledPlugins([tick]);
		const { host } = hostOver(installed);
		const { release } = holdNextList(installed);
		const running = host.refresh();
		await until(() => installed.list.mock.calls.length === 1);
		await settle();

		installed.set(tick, await pluginArchive(TOCK));
		const later = host.refresh();
		release();
		await later;

		expect(idsIn(host)).toEqual([SHORT_TYPE, TICK, TOCK]);
		await running;
	});

	it("share one more read, however many are asked for while one runs", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK)]);
		const { host } = hostOver(installed);
		const { release } = holdNextList(installed);
		const running = host.refresh();
		await until(() => installed.list.mock.calls.length === 1);

		const later = Array.from({ length: 10 }, () => host.refresh());
		release();
		await Promise.all([running, ...later]);

		expect(installed.list).toHaveBeenCalledTimes(2);
		expect(installed.archivesRead()).toEqual([TICK]);
	});

	it("leave the old snapshot in place until the new one is whole", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK)]);
		const { host } = hostOver(installed);
		const before = host.current();
		const { release } = holdNextList(installed);
		const running = host.refresh();
		await settle();

		expect(host.current()).toBe(before);

		release();
		await running;
		expect(host.current()).not.toBe(before);
	});
});

describe("refreshing while the installed plugins cannot be read", () => {
	const outage = () => Object.assign(new Error("Failed query: select\nparams: secret-parameter"), { cause: new Error("connect ECONNREFUSED") });

	it("keeps the snapshot, does not reject, and logs once until it can read again", async () => {
		const tick = await pluginArchive(TICK);
		const installed = new InstalledPlugins([tick]);
		const { host, logged } = hostOver(installed);
		await host.refresh();
		const snapshot = host.current();
		const fail = async () => {
			throw outage();
		};

		installed.list.mockImplementationOnce(fail).mockImplementationOnce(fail);
		await host.refresh();
		await host.refresh();

		expect(host.current()).toBe(snapshot);
		expect(logged).toHaveLength(1);
		expect(logged[0]).not.toContain("secret-parameter");

		installed.set(tick, await pluginArchive(TOCK));
		await host.refresh();
		expect(idsIn(host)).toEqual([SHORT_TYPE, TICK, TOCK]);

		installed.list.mockImplementationOnce(fail);
		await host.refresh();
		expect(logged).toHaveLength(2);
	});

	it("keeps the bundled plugins when the first read fails, and catches up at the next refresh", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK)]);
		const { host } = hostOver(installed);
		installed.list.mockRejectedValueOnce(outage());

		await host.refresh();
		expect(idsIn(host)).toEqual([SHORT_TYPE]);

		await host.refresh();
		expect(idsIn(host)).toEqual([SHORT_TYPE, TICK]);
	});

	it("keeps the whole snapshot when only an archive cannot be read, and reads it at the next refresh", async () => {
		const tick = await pluginArchive(TICK);
		const installed = new InstalledPlugins([tick]);
		const { host, logged } = hostOver(installed);
		await host.refresh();
		const snapshot = host.current();
		installed.set(tick, await pluginArchive(TOCK));
		installed.archive.mockRejectedValueOnce(outage());

		await host.refresh();
		expect(host.current()).toBe(snapshot);
		expect(logged).toHaveLength(1);

		await host.refresh();
		expect(idsIn(host)).toEqual([SHORT_TYPE, TICK, TOCK]);
	});
});

describe("a plugin removed while it was being read", () => {
	it("is left out without a word, and read again at the next refresh if it is still listed", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK)]);
		const { host, logged } = hostOver(installed);
		installed.archive.mockResolvedValueOnce(undefined);

		await host.refresh();
		expect(idsIn(host)).toEqual([SHORT_TYPE]);
		expect(logged).toEqual([]);

		await host.refresh();
		expect(idsIn(host)).toEqual([SHORT_TYPE, TICK]);
	});
});
