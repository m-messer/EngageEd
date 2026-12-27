import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { plugins, pluginVersions, users } from "@engageed/db";
import { PLUGINS_CHANGED_CHANNEL } from "@engageed/shared";
import { loadConfig } from "../../../src/config";
import { createInstalledPluginStore, type InstalledPluginStore, PluginInstallError } from "../../../src/services/installed-plugins";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { serverCheckedArchive } from "../../support/checker-settings";
import { archiveOf, manifestOf, newPublisher } from "../../support/plugin-archives";
import { createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../support/services";

// F15, slice checker-settings: an installed plugin's checker settings, given
// at install and changed afterwards (ADR-016), criterion C1, by calling the
// service the command calls. They are stored with the plugin, not with a
// version, so an upgrade keeps them and changing them needs no new version.
// A value that is a URL, one that parses with a host, must name a host in
// PLUGIN_CHECKER_HOSTS. A refusal writes and announces nothing, and repeats
// no value, since a value may be a secret.
//
// Creates and drops a throwaway database; skipped when Postgres does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

const PLUGIN_ID = "org.example.tick";
const ALLOWED_URL = "http://checker.example.org:9000/check";
/** A value that must never be repeated. */
const SECRET = "s3cret-token-value";

const publisher = newPublisher("example-2026", "org.example");

type Announced = { channel: string; message: string };

describe.runIf(servicesRequired && !reachable)("installed plugins' checker settings (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("installed plugins' checker settings against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let store: InstalledPluginStore;
	let announced: Announced[];

	/** A store with the hosts allowed, as PLUGIN_CHECKER_HOSTS lists them, that records what it announces. */
	function storeAllowing(hosts: string): InstalledPluginStore {
		return createInstalledPluginStore(postgres.db, {
			config: { ...loadConfig({ PLUGIN_CHECKER_HOSTS: hosts }), pluginTrustedKeys: [publisher.trustedKey] },
			redis: {
				publish: async (channel, message) => {
					announced.push({ channel, message });
				},
			},
		});
	}

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	beforeEach(async () => {
		await postgres.db.delete(users);
		await postgres.db.delete(plugins);
		announced = [];
		store = storeAllowing("checker.example.org,grader.example.org");
	});

	/** Every row of both tables. */
	async function stored() {
		return {
			plugins: await postgres.db.select().from(plugins).orderBy(asc(plugins.id)),
			versions: await postgres.db.select().from(pluginVersions).orderBy(asc(pluginVersions.pluginId), asc(pluginVersions.version)),
		};
	}

	/** The plugin's stored checker settings. */
	async function settingsOf(id = PLUGIN_ID): Promise<unknown> {
		const [row] = await postgres.db.select().from(plugins).where(eq(plugins.id, id));
		expect(row, `${id} is installed`).toBeDefined();
		return (row as Record<string, unknown>).checkerSettings;
	}

	/**
	 * Runs something that must be refused for the reason, checks that it wrote
	 * and announced nothing and that its one sentence repeats none of the
	 * values, and gives the sentence.
	 */
	async function refusal(code: string, action: () => Promise<unknown>, values: readonly string[]): Promise<string> {
		const before = await stored();
		const announcedBefore = announced.length;
		let thrown: unknown;
		try {
			await action();
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(PluginInstallError);
		const refused = thrown as PluginInstallError;
		expect(refused.code).toBe(code);
		expect(refused.message.endsWith("."), refused.message).toBe(true);
		expect(refused.message.split("\n")).toHaveLength(1);
		for (const value of values) {
			expect(refused.message).not.toContain(value);
		}
		expect(await stored()).toEqual(before);
		expect(announced).toHaveLength(announcedBefore);
		return refused.message;
	}

	describe("install", () => {
		it("stores the settings with the plugin, and none with its version", async () => {
			const { bytes } = await serverCheckedArchive(PLUGIN_ID, publisher);

			await expect(store.install(bytes, { checkerSettings: { URL: ALLOWED_URL, TOKEN: SECRET } })).resolves.toMatchObject({
				id: PLUGIN_ID,
				outcome: "installed",
				announcement: "sent",
			});

			expect(await settingsOf()).toEqual({ URL: ALLOWED_URL, TOKEN: SECRET });
			const { versions } = await stored();
			expect(versions).toHaveLength(1);
			expect(JSON.stringify(Object.values(versions[0]))).not.toContain(SECRET);
		});

		it("stores no settings when none are given", async () => {
			await store.install((await serverCheckedArchive(PLUGIN_ID, publisher)).bytes);

			expect(await settingsOf()).toEqual({});
		});

		it("refuses a key the plugin's checker options do not declare, naming the key and the plugin", async () => {
			const { bytes } = await serverCheckedArchive(PLUGIN_ID, publisher);

			const message = await refusal(
				"unknown_checker_setting",
				() => store.install(bytes, { checkerSettings: { URL: ALLOWED_URL, PASSWORD: SECRET } }),
				[SECRET],
			);

			expect(message).toContain("PASSWORD");
			expect(message).toContain(PLUGIN_ID);
		});

		it("refuses a key that differs from a declared one only in case", async () => {
			const { bytes } = await serverCheckedArchive(PLUGIN_ID, publisher);

			await refusal("unknown_checker_setting", () => store.install(bytes, { checkerSettings: { url: ALLOWED_URL } }), [ALLOWED_URL]);
		});

		it("refuses any setting for a plugin without a checker", async () => {
			const { bytes } = await archiveOf({ manifest: manifestOf(PLUGIN_ID) }, publisher);

			const message = await refusal("unknown_checker_setting", () => store.install(bytes, { checkerSettings: { URL: ALLOWED_URL } }), [
				ALLOWED_URL,
			]);

			expect(message).toContain(PLUGIN_ID);
		});

		it("refuses a URL whose host is not allowed, naming the key and PLUGIN_CHECKER_HOSTS, never the URL or its password", async () => {
			const { bytes } = await serverCheckedArchive(PLUGIN_ID, publisher);
			const url = `http://admin:${SECRET}@checker.elsewhere.example:9000/check`;

			const message = await refusal("checker_host_not_allowed", () => store.install(bytes, { checkerSettings: { URL: url } }), [url, SECRET]);

			expect(message).toContain("URL");
			expect(message).toContain("PLUGIN_CHECKER_HOSTS");
		});

		it("refuses a URL in any key, whatever its scheme, when its host is not allowed", async () => {
			const { bytes } = await serverCheckedArchive(PLUGIN_ID, publisher);

			const message = await refusal(
				"checker_host_not_allowed",
				() => store.install(bytes, { checkerSettings: { URL: ALLOWED_URL, LABEL: "wss://checker.elsewhere.example/socket" } }),
				["checker.elsewhere.example/socket"],
			);

			expect(message).toContain("LABEL");
		});

		it("refuses every URL when PLUGIN_CHECKER_HOSTS is empty, as it is by default", async () => {
			const { bytes } = await serverCheckedArchive(PLUGIN_ID, publisher);

			await refusal("checker_host_not_allowed", () => storeAllowing("").install(bytes, { checkerSettings: { URL: ALLOWED_URL } }), [
				ALLOWED_URL,
			]);
		});

		it("takes a value that names no host with no host allowed, even one with a colon", async () => {
			const { bytes } = await serverCheckedArchive(PLUGIN_ID, publisher);

			await storeAllowing("").install(bytes, { checkerSettings: { TOKEN: `user:${SECRET}`, LABEL: "strict" } });

			expect(await settingsOf()).toEqual({ TOKEN: `user:${SECRET}`, LABEL: "strict" });
		});

		it("matches an allowed host whatever its case, on any port", async () => {
			const { bytes } = await serverCheckedArchive(PLUGIN_ID, publisher);
			const url = "https://GRADER.example.org:8443/check";

			await store.install(bytes, { checkerSettings: { URL: url } });

			expect(await settingsOf()).toEqual({ URL: url });
		});

		it("refuses a host that only ends with an allowed one", async () => {
			const { bytes } = await serverCheckedArchive(PLUGIN_ID, publisher);

			await refusal("checker_host_not_allowed", () => store.install(bytes, { checkerSettings: { URL: "http://evilchecker.example.org/" } }), [
				"evilchecker",
			]);
		});

		// Review finding 4: a URL of another scheme, or a host and port without one, escaped the check.
		it("refuses a URL of a scheme other than http or https, even of an allowed host, naming the key and never the value", async () => {
			const { bytes } = await serverCheckedArchive(PLUGIN_ID, publisher);

			for (const value of ["file:///etc/passwd", "wss://checker.example.org/socket"]) {
				const message = await refusal("checker_scheme_not_allowed", () => store.install(bytes, { checkerSettings: { LABEL: value } }), [value]);

				expect(message).toContain("LABEL");
				expect(message).toContain("http");
			}
		});

		it("refuses a host and port written without a scheme when the host is not allowed", async () => {
			const { bytes } = await serverCheckedArchive(PLUGIN_ID, publisher);

			const message = await refusal("checker_host_not_allowed", () => store.install(bytes, { checkerSettings: { URL: "checker.internal:8080" } }), [
				"checker.internal",
			]);

			expect(message).toContain("PLUGIN_CHECKER_HOSTS");
		});

		it("refuses a setting the plugin's options refuse, never repeating it", async () => {
			const parseOptions = 'return value.LABEL === "loose" ? { success: false, error: { issues: [{ path: ["LABEL"] }] } } : { success: true, data: value };';
			const { bytes } = await serverCheckedArchive(PLUGIN_ID, publisher, { parseOptions });

			let thrown: unknown;
			const before = await stored();
			try {
				await store.install(bytes, { checkerSettings: { URL: ALLOWED_URL, LABEL: "loose" } });
			} catch (error) {
				thrown = error;
			}

			expect(thrown).toBeInstanceOf(Error);
			expect((thrown as Error).message).not.toContain("loose");
			expect(await stored()).toEqual(before);
			expect(announced).toEqual([]);
		});

		// Review finding 8: the admin gave the key, so the refusal names the key, not the variable it stands for.
		it("names a refused setting by the key the admin gave, not as a CHECKER_ variable", async () => {
			const parseOptions = 'return value.LABEL === "loose" ? { success: false, error: { issues: [{ path: ["LABEL"] }] } } : { success: true, data: value };';
			const { bytes } = await serverCheckedArchive(PLUGIN_ID, publisher, { parseOptions });

			const message = await refusal("invalid_checker_setting", () => store.install(bytes, { checkerSettings: { URL: ALLOWED_URL, LABEL: "loose" } }), [
				"loose",
			]);

			expect(message).toContain("LABEL");
			expect(message).toContain(PLUGIN_ID);
			expect(message).not.toContain("CHECKER_TICK_LABEL");
		});

		it("still names a refused CHECKER_ variable of the process by its name, when no stored setting stands over it", async () => {
			const parseOptions = 'return value.LABEL === "loose" ? { success: false, error: { issues: [{ path: ["LABEL"] }] } } : { success: true, data: value };';
			const { bytes } = await serverCheckedArchive(PLUGIN_ID, publisher, { parseOptions });
			const withVariable = createInstalledPluginStore(postgres.db, {
				config: {
					...loadConfig({ PLUGIN_CHECKER_HOSTS: "checker.example.org", CHECKER_TICK_LABEL: "loose" }),
					pluginTrustedKeys: [publisher.trustedKey],
				},
				redis: { publish: async () => undefined },
			});

			let thrown: unknown;
			try {
				await withVariable.install(bytes, { checkerSettings: { URL: ALLOWED_URL } });
			} catch (error) {
				thrown = error;
			}

			expect((thrown as Error).message).toContain("CHECKER_TICK_LABEL");
			expect((thrown as Error).message).not.toContain("loose");
		});

		it("keeps the settings when a version is upgraded without any, and the new version is made with them", async () => {
			await store.install((await serverCheckedArchive(PLUGIN_ID, publisher)).bytes, { checkerSettings: { URL: ALLOWED_URL, LABEL: "strict" } });

			await expect(store.install((await serverCheckedArchive(PLUGIN_ID, publisher, { version: "1.1.0" })).bytes)).resolves.toMatchObject({
				outcome: "replaced",
			});

			expect(await settingsOf()).toEqual({ URL: ALLOWED_URL, LABEL: "strict" });
		});

		it("replaces the settings when a version is upgraded with some", async () => {
			await store.install((await serverCheckedArchive(PLUGIN_ID, publisher)).bytes, { checkerSettings: { URL: ALLOWED_URL, LABEL: "strict" } });

			await store.install((await serverCheckedArchive(PLUGIN_ID, publisher, { version: "1.1.0" })).bytes, {
				checkerSettings: { URL: "http://grader.example.org/check" },
			});

			expect(await settingsOf()).toEqual({ URL: "http://grader.example.org/check" });
		});

		it("refuses an upgrade whose checker no longer declares a stored key, until it is given settings it does", async () => {
			await store.install((await serverCheckedArchive(PLUGIN_ID, publisher)).bytes, { checkerSettings: { URL: ALLOWED_URL, LABEL: "strict" } });
			const upgrade = await serverCheckedArchive(PLUGIN_ID, publisher, { version: "1.1.0", optionKeys: ["URL"] });

			const message = await refusal("unknown_checker_setting", () => store.install(upgrade.bytes), ["strict"]);
			expect(message).toContain("LABEL");

			await store.install(upgrade.bytes, { checkerSettings: { URL: ALLOWED_URL } });
			expect(await settingsOf()).toEqual({ URL: ALLOWED_URL });
		});
	});

	describe("changing the settings of an installed plugin", () => {
		beforeEach(async () => {
			await store.install((await serverCheckedArchive(PLUGIN_ID, publisher)).bytes, { checkerSettings: { URL: ALLOWED_URL, LABEL: "strict" } });
			announced = [];
		});

		it("replaces them with exactly those given, and announces the change", async () => {
			await expect(store.configure(PLUGIN_ID, { URL: "http://grader.example.org/check", TOKEN: SECRET })).resolves.toEqual({
				changed: true,
				announcement: "sent",
			});

			expect(await settingsOf()).toEqual({ URL: "http://grader.example.org/check", TOKEN: SECRET });
			expect(announced).toEqual([{ channel: PLUGINS_CHANGED_CHANNEL, message: JSON.stringify({ pluginId: PLUGIN_ID }) }]);
		});

		it("changes and announces nothing when they are the same", async () => {
			await expect(store.configure(PLUGIN_ID, { LABEL: "strict", URL: ALLOWED_URL })).resolves.toEqual({
				changed: false,
				announcement: "not_needed",
			});

			expect(announced).toEqual([]);
		});

		it("leaves the version, and whether it is enabled, as they were", async () => {
			await store.disable(PLUGIN_ID);
			const [before] = await postgres.db.select({ version: plugins.activeVersion, enabled: plugins.enabled }).from(plugins);

			await store.configure(PLUGIN_ID, { URL: "http://grader.example.org/check" });

			const [after] = await postgres.db.select({ version: plugins.activeVersion, enabled: plugins.enabled }).from(plugins);
			expect(after).toEqual(before);
		});

		it("names a plugin that is not installed", async () => {
			const message = await refusal("not_installed", () => store.configure("org.example.tock", { URL: ALLOWED_URL }), [ALLOWED_URL]);

			expect(message).toContain("org.example.tock");
		});

		it("refuses a key the plugin does not declare, keeping the settings it had", async () => {
			const message = await refusal("unknown_checker_setting", () => store.configure(PLUGIN_ID, { URL: ALLOWED_URL, PASSWORD: SECRET }), [
				SECRET,
			]);

			expect(message).toContain("PASSWORD");
			expect(await settingsOf()).toEqual({ URL: ALLOWED_URL, LABEL: "strict" });
		});

		it("refuses a URL whose host is not allowed, keeping the settings it had", async () => {
			const url = `http://checker.elsewhere.example/check?token=${SECRET}`;

			const message = await refusal("checker_host_not_allowed", () => store.configure(PLUGIN_ID, { URL: url }), [url, SECRET]);

			expect(message).toContain("PLUGIN_CHECKER_HOSTS");
			expect(await settingsOf()).toEqual({ URL: ALLOWED_URL, LABEL: "strict" });
		});
	});
});
