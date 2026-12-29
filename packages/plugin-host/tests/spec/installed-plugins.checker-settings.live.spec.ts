import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { plugins } from "@engageed/db";
import { postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../../../apps/api/tests/support/services.js";
import { createInstalledPluginSource, type InstalledPluginSource } from "../../src/index.js";
import { openTestDatabase, type TestDatabase, writePlugin } from "../support/database.js";
import { pluginArchive, TICK, TOCK } from "../support/plugins.js";

// F15, slice checker-settings: reading the installed plugins' stored checker
// settings from Postgres (ADR-016).
//
// Creates and drops a throwaway database; skipped when Postgres does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("reading installed plugins' checker settings (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("reading installed plugins' checker settings from a live Postgres", () => {
	let database: TestDatabase;
	let source: InstalledPluginSource;

	beforeAll(async () => {
		database = await openTestDatabase(resolved.url ?? "");
	});

	afterAll(async () => {
		await database?.close();
	});

	beforeEach(async () => {
		await database.db.delete(plugins);
		source = createInstalledPluginSource(database.db);
	});

	it("gives each enabled plugin's settings by its id, and none for a disabled one", async () => {
		await writePlugin(database.db, [await pluginArchive(TICK)]);
		await writePlugin(database.db, [await pluginArchive(TOCK)], { enabled: false });
		await database.db.update(plugins).set({ checkerSettings: { URL: "http://checker.example.org" } }).where(eq(plugins.id, TICK));

		expect(await source.checkerSettings()).toEqual({ [TICK]: { URL: "http://checker.example.org" } });
	});
});
