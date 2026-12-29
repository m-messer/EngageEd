import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { plugins } from "@engageed/db";
import { postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../../../apps/api/tests/support/services.js";
import { createInstalledPluginSource } from "../../src/index.js";
import { openTestDatabase, type TestDatabase, writePlugin } from "../support/database.js";
import { pluginArchive, TICK } from "../support/plugins.js";

// F15, slice registry: a plugin removed and installed again between the read
// of the list and the read of its archive (ADR-016).
//
// Creates and drops a throwaway database; skipped when Postgres does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.runIf(servicesRequired && !reachable)("reading a reinstalled plugin (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("reading a reinstalled plugin from a live Postgres", () => {
	let database: TestDatabase;

	beforeAll(async () => {
		database = await openTestDatabase(resolved.url ?? "");
	});

	afterAll(async () => {
		await database?.close();
	});

	it("gives no archive for the files listed when the same version now has others", async () => {
		const source = createInstalledPluginSource(database.db);
		await writePlugin(database.db, [await pluginArchive(TICK)]);
		const [listed] = await source.list();

		await database.db.delete(plugins).where(eq(plugins.id, TICK));
		await writePlugin(database.db, [await pluginArchive(TICK)]);

		expect(await source.archive(listed)).toBeUndefined();
	});
});
