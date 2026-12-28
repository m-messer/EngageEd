import { describe, expect, it, vi } from "vitest";
import { SHORT_CHECKED_TYPE, SHORT_TYPE, shortCheckedPlugin, shortPlugin, shortWithoutFeedbacker } from "@engageed/plugin-sdk/testing";
import {
	archiveOf,
	buildTestParts,
	hostOver,
	idsIn,
	InstalledPlugins,
	manifestOf,
	newPublisher,
	pluginArchive,
	publisher,
	runsOf,
	TACK,
	TICK,
	TOCK,
	withMoreCode,
} from "../support/plugins.js";

/*
 * F15, slice registry: the snapshot a process holds of its plugins
 * (ADR-016), criteria S4 and S5: what is in it, what is left out, and when a
 * new one takes its place.
 */

/** A publisher nobody trusts, though its key goes by a trusted one's id. */
const stranger = newPublisher(publisher.trustedKey.keyId, publisher.trustedKey.idPrefix);

/** The code of a plugin that throws when the registry reads its type. */
const throwingType = `export default { manifest: ${JSON.stringify(manifestOf(TICK))}, get type() { throw new Error("words of its own"); } };`;

const refusesOptions = 'return { success: false, error: { issues: [{ path: ["URL"], message: "words of its own" }] } };';

/** A plugin whose checker throws an error of the class whose messages are core's everywhere else. */
async function checkerThrowingRegistryError() {
	const archive = await pluginArchive(TICK, { envName: "TICK", createChecker: 'throw new PluginRegistryError("words of its own");' });
	return withMoreCode(archive, 'import { PluginRegistryError } from "@engageed/plugin-sdk";');
}

describe("a plugin host before its first refresh", () => {
	it("holds the bundled plugins, with the parts built from them", () => {
		const { host } = hostOver(new InstalledPlugins(), { bundled: [shortPlugin, shortCheckedPlugin] });

		expect(idsIn(host)).toEqual([SHORT_TYPE, SHORT_CHECKED_TYPE]);
		expect(host.current().parts.checkers.has(SHORT_CHECKED_TYPE)).toBe(true);
	});

	it("throws, naming the plugin, when a bundled one is malformed", () => {
		expect(() => hostOver(new InstalledPlugins(), { bundled: [shortWithoutFeedbacker] })).toThrow(SHORT_TYPE);
	});

	it("throws what building the app's parts from the bundled plugins throws", () => {
		const buildParts = () => {
			throw new Error("CHECKER_SHORT_URL is not valid.");
		};

		expect(() => hostOver(new InstalledPlugins(), { buildParts })).toThrow("CHECKER_SHORT_URL is not valid.");
	});
});

describe("refreshing a plugin host", () => {
	it("adds the installed plugins after the bundled ones, in the order they were installed, and builds the parts from all", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TOCK, { envName: "TOCK" }), await pluginArchive(TICK)]);
		const { host, logged } = hostOver(installed);

		await host.refresh();

		expect(idsIn(host)).toEqual([SHORT_TYPE, TOCK, TICK]);
		expect(host.current().parts.checkers.has(TOCK)).toBe(true);
		expect(logged).toEqual([]);
	});

	it("keeps the same snapshot, reading and building nothing again, while nothing has changed", async () => {
		const buildParts = vi.fn(buildTestParts);
		const installed = new InstalledPlugins([await pluginArchive(TICK)]);
		const { host } = hostOver(installed, { buildParts });
		await host.refresh();
		const snapshot = host.current();
		const built = buildParts.mock.calls.length;

		await host.refresh();
		await host.refresh();

		expect(host.current()).toBe(snapshot);
		expect(buildParts.mock.calls).toHaveLength(built);
		expect(installed.archivesRead()).toEqual([TICK]);
	});

	it("does not load an unchanged plugin again when another changes", async () => {
		const tick = await pluginArchive(TICK);
		const installed = new InstalledPlugins([tick]);
		const { host } = hostOver(installed);
		await host.refresh();
		const plugin = host.current().registry.plugin(TICK);

		installed.set(tick, await pluginArchive(TOCK));
		await host.refresh();

		expect(idsIn(host)).toEqual([SHORT_TYPE, TICK, TOCK]);
		expect(host.current().registry.plugin(TICK)).toBe(plugin);
		expect(installed.archivesRead()).toEqual([TICK, TOCK]);
	});

	it("runs a new version in place of the old one, leaving the old snapshot as it was", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK)]);
		const { host } = hostOver(installed);
		await host.refresh();
		const old = host.current();

		installed.set(await pluginArchive(TICK, { contentVersion: 2 }, "1.1.0"));
		await host.refresh();

		expect(host.current().registry.plugin(TICK)).toMatchObject({ manifest: { version: "1.1.0" }, shared: { contentVersion: 2 } });
		expect(old.registry.plugin(TICK)).toMatchObject({ manifest: { version: "1.0.0" } });
	});

	it("runs other files of the same version, which a plugin removed and installed again may have", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK)]);
		const { host } = hostOver(installed);
		await host.refresh();

		const other = await pluginArchive(TICK, { contentVersion: 2 });
		installed.set(other);
		await host.refresh();

		expect(host.current().registry.plugin(TICK)?.shared.contentVersion).toBe(2);
		expect(runsOf(other.label)).toBe(1);
	});

	it("makes a disabled plugin's type unavailable, and gives it back when it is enabled", async () => {
		const tick = await pluginArchive(TICK);
		const installed = new InstalledPlugins([tick]);
		const { host } = hostOver(installed);
		await host.refresh();

		installed.set();
		await host.refresh();
		expect(host.current().registry.readContent(TICK, 1, {})).toEqual({ status: "unavailable" });

		installed.set(tick);
		await host.refresh();
		expect(host.current().registry.readContent(TICK, 1, {})).toEqual({ status: "ok", value: {} });
		expect(runsOf(tick.label)).toBe(1);
	});
});

describe("an installed plugin that is left out", () => {
	it.each([
		["whose code throws", () => pluginArchive(TICK, { server: 'throw new Error("words of its own");' })],
		["whose code throws null", () => pluginArchive(TICK, { server: "throw null;" })],
		["that no trusted key signed", () => archiveOf({ manifest: manifestOf(TICK) }, stranger)],
		["whose stored archive is not one", async () => ({ ...(await pluginArchive(TICK)), bytes: new TextEncoder().encode("words of its own") })],
		["with no server part", () => pluginArchive(TICK, { serverPart: false })],
		["whose parts throw while they are read", () => pluginArchive(TICK, { server: throwingType })],
		["whose checker throws while it is made", () => pluginArchive(TICK, { envName: "TICK", createChecker: 'throw new Error("words of its own");' })],
		["whose checker throws the registry's own error with words of its own", checkerThrowingRegistryError],
		["whose settings throw while they are read", () => pluginArchive(TICK, { envName: "TICK", parseOptions: 'throw new Error("words of its own");' })],
		["whose settings are refused", () => pluginArchive(TICK, { envName: "TICK", parseOptions: refusesOptions })],
	])("is one %s: the rest load, and it is logged once by its id", async (_what, archive) => {
		const installed = new InstalledPlugins([await pluginArchive(TOCK), await archive(), await pluginArchive(TACK, { envName: "TACK" })]);
		const { host, logged } = hostOver(installed);

		await host.refresh();
		await host.refresh();
		await host.refresh();

		expect(idsIn(host)).toEqual([SHORT_TYPE, TOCK, TACK]);
		expect(host.current().parts.checkers.has(TACK)).toBe(true);
		expect(logged).toHaveLength(1);
		expect(logged[0]).toContain(TICK);
		expect(logged[0]).not.toContain("words of its own");
		expect(logged[0]).not.toContain(publisher.trustedKey.publicKey);
		expect(logged[0].split("\n")).toHaveLength(1);
	});

	it("does not fall back to the version before it, which may not read what the new one stored on another replica", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK)]);
		const { host } = hostOver(installed);
		await host.refresh();

		installed.set(await pluginArchive(TICK, { server: "throw null;" }, "1.1.0"));
		await host.refresh();

		expect(idsIn(host)).toEqual([SHORT_TYPE]);
	});

	it("is logged again when another version of it fails too", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK, { server: "throw null;" })]);
		const { host, logged } = hostOver(installed);
		await host.refresh();

		installed.set(await pluginArchive(TICK, { server: "throw null;" }, "1.0.1"));
		await host.refresh();

		expect(logged).toHaveLength(2);
	});

	it("is not logged again because another plugin changed", async () => {
		const broken = await pluginArchive(TICK, { envName: "TICK", createChecker: "throw null;" });
		const installed = new InstalledPlugins([broken]);
		const { host, logged } = hostOver(installed);
		await host.refresh();

		installed.set(broken, await pluginArchive(TOCK));
		await host.refresh();

		expect(idsIn(host)).toEqual([SHORT_TYPE, TOCK]);
		expect(logged).toHaveLength(1);
	});
});

describe("installed plugins that clash", () => {
	it("leaves out the one installed later, whatever a process held before", async () => {
		const older = await pluginArchive(TOCK, { envName: "TICK" });
		const newer = await pluginArchive(TICK, { envName: "TICK_EXTRA" });
		const installed = new InstalledPlugins([newer]);
		const running = hostOver(installed);
		await running.host.refresh();
		expect(idsIn(running.host)).toEqual([SHORT_TYPE, TICK]);

		// The older one was disabled until now.
		installed.set(older, newer);
		const started = hostOver(installed);
		await Promise.all([running.host.refresh(), started.host.refresh()]);

		for (const { host, logged } of [running, started]) {
			expect(idsIn(host)).toEqual([SHORT_TYPE, TOCK]);
			expect(logged).toHaveLength(1);
			expect(logged[0]).toContain(TICK);
		}
	});

	it("never leaves out a bundled plugin, whether its settings' name or its id is taken", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK, { envName: "SHORT" }), await pluginArchive(SHORT_TYPE)]);
		const { host, logged } = hostOver(installed, { bundled: [shortPlugin, shortCheckedPlugin] });

		await host.refresh();

		expect(host.current().registry.plugins).toEqual([shortPlugin, shortCheckedPlugin]);
		expect(logged).toHaveLength(2);
	});

	it("keeps the later one when the one before it is left out for another reason", async () => {
		const installed = new InstalledPlugins([
			await pluginArchive(TOCK, { envName: "TICK", createChecker: "throw null;" }),
			await pluginArchive(TICK, { envName: "TICK" }),
		]);
		const { host } = hostOver(installed);

		await host.refresh();

		expect(idsIn(host)).toEqual([SHORT_TYPE, TICK]);
	});
});

describe("a snapshot's digest", () => {
	/** The digest of a new process over the installed plugins. */
	async function digestOver(installed: InstalledPlugins, options: Parameters<typeof hostOver>[1] = {}): Promise<string> {
		const { host } = hostOver(installed, options);
		await host.refresh();
		return host.current().digest;
	}

	it("is there with nothing installed, before and after a refresh, whatever is bundled", async () => {
		const { host } = hostOver(new InstalledPlugins());
		const before = host.current().digest;

		expect(before).not.toBe("");
		expect(await digestOver(new InstalledPlugins(), { bundled: [shortCheckedPlugin] })).toBe(before);
	});

	it("is equal on two processes with the same plugins, even when one cannot load them", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK), await pluginArchive(TOCK)]);
		const digest = await digestOver(installed);

		expect(await digestOver(installed)).toBe(digest);
		expect(await digestOver(installed, { publishers: [] })).toBe(digest);
	});

	it("differs for other plugins, versions, files or orders", async () => {
		const tick = await pluginArchive(TICK);
		const tock = await pluginArchive(TOCK);
		const digests = await Promise.all(
			[
				[],
				[tick],
				[tock],
				[tick, tock],
				[tock, tick],
				[await pluginArchive(TICK, { label: tick.label }, "1.0.1")],
				[await pluginArchive(TICK)],
			].map((archives) => digestOver(new InstalledPlugins(archives))),
		);

		expect(new Set(digests).size).toBe(digests.length);
	});
});

describe("what a snapshot says is installed", () => {
	it("is nothing before the first refresh", () => {
		const { host } = hostOver(new InstalledPlugins());

		expect(host.current().installed).toEqual([]);
	});

	it("is each enabled plugin's active version, in order, whether or not this process could load it", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TOCK), await pluginArchive(TICK)]);
		const { host } = hostOver(installed, { publishers: [] });

		await host.refresh();

		expect(idsIn(host)).toEqual([SHORT_TYPE]);
		expect(host.current().installed).toEqual(await installed.list());
	});

	it("follows a change of version", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK)]);
		const { host } = hostOver(installed);
		await host.refresh();

		installed.set(await pluginArchive(TICK, {}, "1.1.0"));
		await host.refresh();

		expect(host.current().installed.map(({ version }) => version)).toEqual(["1.1.0"]);
	});
});

describe("what a snapshot says is loaded", () => {
	it("is nothing before the first refresh", () => {
		const { host } = hostOver(new InstalledPlugins());

		expect(host.current().loaded).toEqual([]);
	});

	it("is the active version of each installed plugin the registry holds, in its order, while the digest covers the rest", async () => {
		const installed = new InstalledPlugins([
			await pluginArchive(TOCK),
			await pluginArchive(TICK, { server: "throw null;" }),
			await pluginArchive(SHORT_TYPE),
			await pluginArchive(TACK),
		]);
		const { host } = hostOver(installed);

		await host.refresh();

		const [tock, , , tack] = await installed.list();
		expect(idsIn(host)).toEqual([SHORT_TYPE, TOCK, TACK]);
		expect(host.current().loaded).toEqual([tock, tack]);
		expect(host.current().installed).toEqual(await installed.list());
	});

	it("is nothing on a process that trusts no publisher, whose digest is still the one every replica has", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK)]);
		const trusting = hostOver(installed);
		const trustingNobody = hostOver(installed, { publishers: [] });

		await Promise.all([trusting.host.refresh(), trustingNobody.host.refresh()]);

		expect(trusting.host.current().loaded).toEqual(await installed.list());
		expect(trustingNobody.host.current().loaded).toEqual([]);
		expect(trustingNobody.host.current().digest).toBe(trusting.host.current().digest);
	});

	it("follows a plugin that loads on a later refresh", async () => {
		const tick = await pluginArchive(TICK);
		const installed = new InstalledPlugins([await pluginArchive(TICK, { server: "throw null;" })]);
		const { host } = hostOver(installed);
		await host.refresh();
		expect(host.current().loaded).toEqual([]);

		installed.set(tick);
		await host.refresh();

		expect(host.current().loaded).toEqual(await installed.list());
	});
});
