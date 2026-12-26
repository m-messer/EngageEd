import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { plugins } from "@engageed/db";
import { postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../../../apps/api/tests/support/services.js";
import { createInstalledPluginSource, type InstalledPluginSource } from "../../src/index.js";
import { openTestDatabase, type TestDatabase, writePlugin } from "../support/database.js";
import { pluginArchive, rowOf, TACK, TICK, TOCK } from "../support/plugins.js";

// F15, slice registry: reading the installed plugins from Postgres (ADR-016).
//
// Creates and drops a throwaway database; skipped when Postgres does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

const EARLY = new Date("2026-01-01T00:00:00Z");
const LATE = new Date("2026-01-02T00:00:00Z");

describe.runIf(servicesRequired && !reachable)("reading installed plugins (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("reading installed plugins from a live Postgres", () => {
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

	it("lists nothing when nothing is installed", async () => {
		expect(await source.list()).toEqual([]);
	});

	it("lists each active version without its archive, the oldest plugin first and the ids in order within an instant", async () => {
		const [tick, tock, tack] = await Promise.all([pluginArchive(TICK), pluginArchive(TOCK), pluginArchive(TACK)]);
		await writePlugin(database.db, [tack], { createdAt: LATE });
		await writePlugin(database.db, [tock], { createdAt: EARLY });
		await writePlugin(database.db, [tick], { createdAt: EARLY });

		expect(await source.list()).toEqual(
			[tick, tock, tack].map((archive) => {
				const { id, version, signedTextSha256 } = rowOf(archive);
				return { id, version, signedTextSha256 };
			}),
		);
	});

	it("lists the active version alone of a plugin with several", async () => {
		const upgraded = await pluginArchive(TICK, {}, "1.1.0");
		await writePlugin(database.db, [await pluginArchive(TICK), upgraded]);

		expect(await source.list()).toEqual([expect.objectContaining({ version: "1.1.0", signedTextSha256: rowOf(upgraded).signedTextSha256 })]);
	});

	it("leaves out a disabled plugin", async () => {
		await writePlugin(database.db, [await pluginArchive(TICK)], { enabled: false });
		await writePlugin(database.db, [await pluginArchive(TOCK)]);

		expect((await source.list()).map(({ id }) => id)).toEqual([TOCK]);
	});

	it("gives the archive of the version it is asked for, byte for byte", async () => {
		const old = await pluginArchive(TICK);
		const upgraded = await pluginArchive(TICK, {}, "1.1.0");
		await writePlugin(database.db, [old, upgraded]);
		await writePlugin(database.db, [await pluginArchive(TOCK)]);

		for (const archive of [old, upgraded]) {
			const bytes = await source.archive(rowOf(archive));
			expect(Buffer.compare(Buffer.from(bytes ?? []), Buffer.from(archive.bytes))).toBe(0);
		}
	});

	it("gives no archive for a plugin removed since it was listed", async () => {
		await writePlugin(database.db, [await pluginArchive(TICK)]);
		const [listed] = await source.list();
		await database.db.delete(plugins).where(eq(plugins.id, TICK));

		expect(await source.archive(listed)).toBeUndefined();
	});
});
