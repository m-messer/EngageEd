import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { plugins } from "@engageed/db";
import { loadConfig } from "../../../src/config";
import { createInstalledPluginStore, type InstalledPluginStore, PluginInstallError } from "../../../src/services/installed-plugins";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { serverCheckedArchive } from "../../support/checker-settings";
import { newPublisher } from "../../support/plugin-archives";
import { createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../support/services";

// F15, slice checker-settings: installing the active version's own files
// again with checker settings (ADR-016). Only `configure` changes the
// settings of a version that is installed, so other settings are refused
// rather than taken or dropped without a word.
//
// Creates and drops a throwaway database; skipped when Postgres does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

const PLUGIN_ID = "org.example.tick";
const SECRET = "s3cret-token-value";
const publisher = newPublisher("example-2026", "org.example");

describe.runIf(servicesRequired && !reachable)("installing the same files with checker settings (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("installing the same files with checker settings", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let store: InstalledPluginStore;
	let announced: string[];
	let bytes: Uint8Array;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		bytes = (await serverCheckedArchive(PLUGIN_ID, publisher)).bytes;
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	beforeEach(async () => {
		await postgres.db.delete(plugins);
		announced = [];
		store = createInstalledPluginStore(postgres.db, {
			config: { ...loadConfig({ PLUGIN_CHECKER_HOSTS: "checker.example.org" }), pluginTrustedKeys: [publisher.trustedKey] },
			redis: {
				publish: async (_channel, message) => {
					announced.push(message);
				},
			},
		});
		await store.install(bytes, { checkerSettings: { TOKEN: SECRET } });
		announced = [];
	});

	async function settings(): Promise<unknown> {
		const [row] = await postgres.db.select({ checkerSettings: plugins.checkerSettings }).from(plugins).where(eq(plugins.id, PLUGIN_ID));
		return row?.checkerSettings;
	}

	it("changes nothing given the same settings, or none", async () => {
		await expect(store.install(bytes, { checkerSettings: { TOKEN: SECRET } })).resolves.toMatchObject({ outcome: "unchanged" });
		await expect(store.install(bytes)).resolves.toMatchObject({ outcome: "unchanged" });

		expect(await settings()).toEqual({ TOKEN: SECRET });
		expect(announced).toEqual([]);
	});

	it("refuses other settings, pointing to configure and repeating no value", async () => {
		let thrown: unknown;
		try {
			await store.install(bytes, { checkerSettings: { TOKEN: "another-s3cret" } });
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(PluginInstallError);
		expect((thrown as PluginInstallError).code).toBe("checker_settings_differ");
		expect((thrown as PluginInstallError).message).toContain(`configure ${PLUGIN_ID}`);
		expect((thrown as PluginInstallError).message).not.toContain("s3cret");
		expect(await settings()).toEqual({ TOKEN: SECRET });
		expect(announced).toEqual([]);
	});
});
