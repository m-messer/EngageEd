import { describe, expect, it, vi } from "vitest";
import { SHORT_TYPE } from "@engageed/plugin-sdk/testing";
import { buildTestParts, hostOver, idsIn, InstalledPlugins, pluginArchive, TICK, TOCK } from "../support/plugins.js";

/*
 * F15, slice checker-settings: an installed plugin's checker settings are
 * stored with it (ADR-016). A host builds the parts with them, rebuilds when
 * they change, and leaves out a plugin whose stored URL names a host its
 * process does not allow.
 */

const SECRET = "s3cret-token-value";

describe("a plugin host with stored checker settings", () => {
	it("builds the parts with each installed plugin's stored settings, by its type", async () => {
		const buildParts = vi.fn(buildTestParts);
		const installed = new InstalledPlugins([await pluginArchive(TICK, { envName: "TICK" }), await pluginArchive(TOCK)]);
		installed.rows[0].checkerSettings = { TOKEN: SECRET };
		const { host } = hostOver(installed, { buildParts });

		await host.refresh();

		expect(buildParts).toHaveBeenLastCalledWith(host.current().registry, { [TICK]: { TOKEN: SECRET }, [TOCK]: {} });
	});

	it("builds a new snapshot when only the settings change, with the same digest", async () => {
		const buildParts = vi.fn(buildTestParts);
		const installed = new InstalledPlugins([await pluginArchive(TICK, { envName: "TICK" })]);
		const { host } = hostOver(installed, { buildParts });
		await host.refresh();
		const before = host.current();

		installed.rows[0].checkerSettings = { TOKEN: SECRET };
		await host.refresh();

		expect(host.current()).not.toBe(before);
		expect(host.current().digest).toBe(before.digest);
		expect(host.current().registry.plugin(TICK)).toBe(before.registry.plugin(TICK));
		expect(buildParts).toHaveBeenLastCalledWith(host.current().registry, { [TICK]: { TOKEN: SECRET } });
		expect(JSON.stringify(host.current().installed)).not.toContain(SECRET);
	});

	it("keeps the snapshot while the settings stay the same, in whatever order they are read", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK, { envName: "TICK" })]);
		installed.rows[0].checkerSettings = { TOKEN: SECRET, URL: "http://checker.example.org" };
		const { host } = hostOver(installed, { checkerHosts: ["checker.example.org"] });
		await host.refresh();
		const before = host.current();

		installed.rows[0].checkerSettings = { URL: "http://checker.example.org", TOKEN: SECRET };
		await host.refresh();

		expect(host.current()).toBe(before);
	});

	it("leaves out a plugin whose stored URL names a host that is not allowed, logging its id and never the URL", async () => {
		const url = `http://checker.elsewhere.example/?token=${SECRET}`;
		const installed = new InstalledPlugins([await pluginArchive(TICK, { envName: "TICK" }), await pluginArchive(TOCK)]);
		installed.rows[0].checkerSettings = { URL: url };
		const { host, logged } = hostOver(installed, { checkerHosts: ["checker.example.org"] });

		await host.refresh();

		expect(idsIn(host)).toEqual([SHORT_TYPE, TOCK]);
		expect(logged).toHaveLength(1);
		expect(logged[0]).toContain(TICK);
		expect(logged[0]).toContain("PLUGIN_CHECKER_HOSTS");
		expect(logged[0]).not.toContain("elsewhere");
		expect(logged[0]).not.toContain(SECRET);

		installed.rows[0].checkerSettings = { URL: "http://checker.example.org/" };
		await host.refresh();
		expect(idsIn(host)).toEqual([SHORT_TYPE, TICK, TOCK]);
	});

	// Review finding 4: a stored URL of another scheme escaped the check.
	it("leaves out a plugin whose stored setting is a URL that is not http or https, saying so and never giving the URL", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK, { envName: "TICK" })]);
		installed.rows[0].checkerSettings = { URL: "file:///etc/checker-secrets" };
		const { host, logged } = hostOver(installed, { checkerHosts: ["checker.example.org"] });

		await host.refresh();

		expect(idsIn(host)).toEqual([SHORT_TYPE]);
		expect(logged[0]).toContain(TICK);
		expect(logged[0]).toContain("not http or https");
		expect(logged[0]).not.toContain("checker-secrets");
	});

	it("leaves out a plugin whose stored settings are not all text, as only someone writing to the table could make them", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK, { envName: "TICK" })]);
		installed.rows[0].checkerSettings = { URL: { href: "http://checker.elsewhere.example/" } } as unknown as Record<string, string>;
		const { host, logged } = hostOver(installed, { checkerHosts: ["checker.example.org"] });

		await host.refresh();

		expect(idsIn(host)).toEqual([SHORT_TYPE]);
		expect(logged[0]).toContain(TICK);
		expect(logged[0]).not.toContain("elsewhere");
	});
});
