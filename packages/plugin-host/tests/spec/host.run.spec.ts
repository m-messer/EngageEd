import { describe, expect, it } from "vitest";
import { SHORT_TYPE } from "@engageed/plugin-sdk/testing";
import { hostOver, idsIn, InstalledPlugins, pluginArchive, settle, TICK, TOCK } from "../support/plugins.js";

/*
 * F15, slice registry: a request or a job keeps the snapshot it started with
 * (ADR-016), criterion S2.
 */

/** A host over one installed plugin, and a function that installs another. */
async function hostWithTick() {
	const tick = await pluginArchive(TICK);
	const tock = await pluginArchive(TOCK);
	const installed = new InstalledPlugins([tick]);
	const { host } = hostOver(installed);
	await host.refresh();
	return {
		host,
		installed,
		/** Commits the change, which no process has seen yet. */
		commitTock: () => installed.set(tick, tock),
		installTock: async () => {
			installed.set(tick, tock);
			await host.refresh();
		},
	};
}

const BEFORE = [SHORT_TYPE, TICK];
const AFTER = [SHORT_TYPE, TICK, TOCK];

describe("running work on one snapshot", () => {
	it("sees the snapshot it started with across awaits, while everything outside sees the newest", async () => {
		const { host, installTock } = await hostWithTick();
		let swapped = (): void => undefined;
		const swap = new Promise<void>((resolve) => {
			swapped = resolve;
		});

		const work = host.run(async () => {
			const started = host.current();
			await swap;
			await settle();
			expect(host.current()).toBe(started);
			return idsIn(host);
		});
		await installTock();
		expect(idsIn(host)).toEqual(AFTER);
		const later = host.run(async () => {
			await settle();
			return idsIn(host);
		});
		swapped();

		expect(await work).toEqual(BEFORE);
		expect(await later).toEqual(AFTER);
	});

	it("keeps its snapshot when the refresh is asked for inside it", async () => {
		const { host, installTock } = await hostWithTick();

		await host.run(async () => {
			await installTock();
			expect(idsIn(host)).toEqual(BEFORE);
		});

		expect(idsIn(host)).toEqual(AFTER);
	});

	it("keeps the outer snapshot in work within work", async () => {
		const { host, installTock } = await hostWithTick();

		const inner = await host.run(async () => {
			await installTock();
			return host.run(async () => {
				await settle();
				return idsIn(host);
			});
		});

		expect(inner).toEqual(BEFORE);
	});

	it("gives back what the work gives, and passes on what it throws", async () => {
		const { host } = await hostWithTick();
		const failure = new Error("The work failed.");

		expect(host.run(() => 42)).toBe(42);
		expect(() =>
			host.run(() => {
				throw failure;
			}),
		).toThrow(failure);
		await expect(host.run(() => Promise.reject(failure))).rejects.toBe(failure);
	});
});

describe("catching up in the middle of work", () => {
	it("reads the plugins again and moves the work to the newest snapshot", async () => {
		const { host, commitTock } = await hostWithTick();

		await host.run(async () => {
			commitTock();
			await host.catchUp();
			expect(idsIn(host)).toEqual(AFTER);
			await settle();
			expect(idsIn(host)).toEqual(AFTER);
		});
	});

	it("moves to a snapshot that was swapped in since the work started, though nothing has changed after it", async () => {
		const { host, installTock } = await hostWithTick();

		await host.run(async () => {
			await installTock();
			await host.catchUp();
			expect(idsIn(host)).toEqual(AFTER);
		});
	});

	it("moves the work around it too, and no other work", async () => {
		const { host, commitTock } = await hostWithTick();
		let caughtUp = (): void => undefined;
		const catchingUp = new Promise<void>((resolve) => {
			caughtUp = resolve;
		});
		const other = host.run(async () => {
			await catchingUp;
			return idsIn(host);
		});

		await host.run(async () => {
			commitTock();
			await host.run(() => host.catchUp());
			expect(idsIn(host)).toEqual(AFTER);
		});
		caughtUp();

		expect(await other).toEqual(BEFORE);
	});

	it("keeps the plugins it has when they cannot be read, without rejecting", async () => {
		const { host, installed } = await hostWithTick();
		installed.list.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));

		await host.run(async () => {
			await host.catchUp();
			expect(idsIn(host)).toEqual(BEFORE);
		});
	});

	it("only refreshes when it is called outside any work", async () => {
		const { host, commitTock } = await hostWithTick();
		commitTock();

		await host.catchUp();

		expect(idsIn(host)).toEqual(AFTER);
	});
});
