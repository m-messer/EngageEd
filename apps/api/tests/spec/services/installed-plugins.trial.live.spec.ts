import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { plugins, pluginVersions } from "@engageed/db";
import { PluginRegistryError } from "@engageed/plugin-sdk";
import { PLUGINS } from "@engageed/plugins";
import { type Config, loadConfig } from "../../../src/config";
import { createInstalledPluginStore, type InstalledPluginStoreOptions } from "../../../src/services/installed-plugins";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { archiveOf, hasRun, manifestOf, newPublisher, type PluginSource, type Publisher, signedArchiveOf } from "../../support/plugin-archives";
import { createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../support/services";

// F15, slice store: which plugins a new one is tried beside, and installs that
// overtake each other (ADR-016). The interleavings are arranged through the
// database handle the store is given, so each happens on every run.
//
// Creates and drops a throwaway database; skipped when Postgres does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

const PLUGIN_ID = "org.example.tick";
const OTHER_ID = "org.example.tock";
const THIRD_ID = "org.example.tack";
const publisher = newPublisher("example-2026", "org.example");

const archive = (id: string, changes: Partial<PluginSource> = {}, version = "1.0.0") =>
	archiveOf({ manifest: manifestOf(id, version), ...changes }, publisher);

describe.runIf(servicesRequired && !reachable)("trying plugins (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("trying plugins against a live Postgres", () => {
	type Database = Postgres["db"];
	type RunTransaction = Database["transaction"];

	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;

	function storeWith({
		db = postgres.db,
		publishers = [publisher],
		checkerConfigByType = {},
		bundled,
	}: {
		db?: Database;
		publishers?: readonly Publisher[];
		checkerConfigByType?: Config["checkerConfigByType"];
		bundled?: InstalledPluginStoreOptions["bundled"];
	} = {}) {
		return createInstalledPluginStore(db, {
			config: { ...loadConfig({}), pluginTrustedKeys: publishers.map(({ trustedKey }) => trustedKey), checkerConfigByType },
			redis: { publish: async () => undefined },
			bundled,
		});
	}

	/** The database with its transactions run another way. */
	function withTransactions(run: (original: RunTransaction) => RunTransaction): Database {
		const original = postgres.db.transaction.bind(postgres.db) as RunTransaction;
		return new Proxy(postgres.db, {
			get: (target, key) => (key === "transaction" ? run(original) : Reflect.get(target, key, target)),
		});
	}

	const installedIds = async () => (await postgres.db.select({ id: plugins.id }).from(plugins)).map(({ id }) => id).sort();

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	beforeEach(async () => {
		await postgres.db.delete(plugins);
	});

	describe("the checker settings a new one is tried with", () => {
		const parseOptions =
			'return value.URL === "http://checker" ? { success: true, data: value } : { success: false, error: { issues: [{ path: ["URL"], message: "hunter2" }] } };';

		/** Installs a plugin that refuses any address but one, by a command with the variable set to the given address. */
		async function installWith(address: string) {
			const { bytes } = await archive(PLUGIN_ID, { envName: "TICK", parseOptions });
			const config = { ...loadConfig({ CHECKER_TICK_URL: address }), pluginTrustedKeys: [publisher.trustedKey] };
			return createInstalledPluginStore(postgres.db, { config, redis: { publish: async () => undefined } }).install(bytes);
		}

		it("are its own CHECKER_* variables, as the running processes read them", async () => {
			await expect(installWith("http://checker")).resolves.toMatchObject({ outcome: "installed" });
		});

		it("are named without their value when the plugin refuses them", async () => {
			const refused = await installWith("nonsense").catch((error: unknown) => error);

			expect(refused).toBeInstanceOf(PluginRegistryError);
			expect((refused as Error).message).toContain("CHECKER_TICK_URL");
			expect((refused as Error).message).not.toContain("nonsense");
			expect(await installedIds()).toEqual([]);
		});
	});

	describe("the plugins beside a new one", () => {
		it("leaves out one whose own settings are no longer given", async () => {
			const parseOptions =
				'return "URL" in value ? { success: true, data: value } : { success: false, error: { issues: [{ path: ["URL"], message: "" }] } };';
			const other = await archive(OTHER_ID, { envName: "TOCK", parseOptions });
			await storeWith({ checkerConfigByType: { [OTHER_ID]: { URL: "http://checker" } } }).install(other.bytes);

			await expect(storeWith().install((await archive(PLUGIN_ID)).bytes)).resolves.toMatchObject({ outcome: "installed" });
		});

		it("leaves out one that no longer fits beside the bundled plugins", async () => {
			const envName = PLUGINS.find(({ checked }) => checked !== undefined)?.checked?.envName;
			await storeWith({ bundled: [] }).install((await archive(OTHER_ID, { envName })).bytes);

			await expect(storeWith().install((await archive(PLUGIN_ID)).bytes)).resolves.toMatchObject({ outcome: "installed" });
		});

		it("neither runs nor counts an archive stored under another plugin's id", async () => {
			const store = storeWith();
			await store.install((await archive(OTHER_ID)).bytes);
			const misplaced = await archive(THIRD_ID, { envName: "TICK" });
			await postgres.db.update(pluginVersions).set({ archive: misplaced.bytes }).where(eq(pluginVersions.pluginId, OTHER_ID));

			await expect(store.install((await archive(PLUGIN_ID, { envName: "TICK" })).bytes)).resolves.toMatchObject({ outcome: "installed" });

			expect(hasRun(misplaced.label)).toBe(false);
		});
	});

	it("refuses a plugin whose parts throw while they are read, repeating nothing they threw", async () => {
		const manifest = JSON.stringify(manifestOf(PLUGIN_ID));
		const server = `export default { manifest: ${manifest}, get type() { throw new Error("words of its own"); } };`;

		const refusal = await storeWith()
			.install((await archive(PLUGIN_ID, { server })).bytes)
			.catch((error: unknown) => error);

		expect(refusal).toMatchObject({ name: "PluginRegistryError", pluginId: PLUGIN_ID });
		expect((refusal as Error).message).not.toContain("words of its own");
	});

	// The stored archive keeps its old signature, so calling it installed would leave the admin with a plugin nothing runs.
	it("does not call a version installed when only a new signature on the same files can be trusted", async () => {
		const oldPublisher = newPublisher("example-2025", "org.example");
		const { bytes, files } = await archiveOf({ manifest: manifestOf(PLUGIN_ID) }, oldPublisher);
		await storeWith({ publishers: [oldPublisher] }).install(bytes);

		await expect(storeWith().install(await signedArchiveOf(files, publisher))).rejects.toMatchObject({
			code: "active_version_unreadable",
		});
	});

	describe("installs that overtake each other", () => {
		it("checks again when another plugin is installed between the check and the write", async () => {
			const clashing = await archive(OTHER_ID, { envName: "TICK_EXTRA" });
			let transactions = 0;
			const overtaken = withTransactions((original) => async (work, settings) => {
				transactions += 1;
				if (transactions === 1) {
					await storeWith().install(clashing.bytes);
				}
				return original(work, settings);
			});

			await expect(storeWith({ db: overtaken }).install((await archive(PLUGIN_ID, { envName: "TICK" })).bytes)).rejects.toMatchObject({
				name: "PluginRegistryError",
				message: expect.stringContaining(OTHER_ID),
			});

			expect(transactions).toBe(1);
			await expect(installedIds()).resolves.toEqual([OTHER_ID]);
		});

		// Both have read the plugins and written their own before either commits, which only a serializable transaction refuses.
		it("lets in one of two plugins whose checker names clash, when both decide before either commits", async () => {
			let deciding = 0;
			let release: () => void = () => undefined;
			const bothDecided = new Promise<void>((settle) => {
				release = settle;
			});
			const together = withTransactions((original) => (work, settings) =>
				original(async (transaction) => {
					const result = await work(transaction);
					deciding += 1;
					if (deciding === 2) {
						release();
					}
					await bothDecided;
					return result;
				}, settings),
			);
			const store = storeWith({ db: together });
			const archives = [await archive(PLUGIN_ID, { envName: "TICK" }), await archive(OTHER_ID, { envName: "TICK_EXTRA" })];

			const results = await Promise.allSettled(archives.map(({ bytes }) => store.install(bytes)));

			expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
			expect(results.find((result) => result.status === "rejected")?.reason).toMatchObject({ name: "PluginRegistryError" });
			await expect(installedIds()).resolves.toHaveLength(1);
		});

		it("gives up after a few tries, asking for the command to be run again", async () => {
			let transactions = 0;
			const neverSerializable = withTransactions(() => async () => {
				transactions += 1;
				throw Object.assign(new Error("could not serialize access"), { code: "40001" });
			});

			const refusal = await storeWith({ db: neverSerializable })
				.install((await archive(PLUGIN_ID)).bytes)
				.catch((error: unknown) => error);

			expect(refusal).toMatchObject({ name: "PluginInstallError", code: "overtaken" });
			expect((refusal as Error).message).toContain("again");
			expect(transactions).toBeGreaterThan(1);
			expect(transactions).toBeLessThanOrEqual(10);
			await expect(installedIds()).resolves.toEqual([]);
		});
	});
});
