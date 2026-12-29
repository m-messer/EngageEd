import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { plugins } from "@engageed/db";
import { createPostgres, type Postgres } from "../../src/services/postgres";
import { archiveOf, manifestOf, newPublisher, trustedKeysText } from "../support/plugin-archives";
import { failureOf, runPluginCommand } from "../support/plugin-command";
import { writePluginRows } from "../support/plugin-rows";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../support/services";

// F15, slice store: the plugins command ends by itself whatever the plugin's
// code leaves running (ADR-016). Skipped when Postgres or Valkey does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

describe.runIf(servicesRequired && !reachable)("ending the plugins command (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

describe.skipIf(!reachable)("ending the plugins command", { timeout: 60_000 }, () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
	});

	beforeEach(async () => {
		await postgres.db.delete(plugins);
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	it("ends after installing a plugin whose code keeps a timer running", async () => {
		const publisher = newPublisher("example-2026", "org.example");
		const { bytes } = await archiveOf(
			{
				manifest: manifestOf("org.example.tick"),
				envName: "TICK",
				createChecker: "setInterval(() => undefined, 1000); return { check: async () => ({ correct: true }), equivalent: async () => true };",
			},
			publisher,
		);

		const { status, stderr } = await runPluginCommand(["install", "-"], {
			env: { DATABASE_URL: database.url, REDIS_URL: redisUrl, PLUGIN_TRUSTED_KEYS: trustedKeysText([publisher]) },
			input: bytes,
		});

		expect(status, stderr).toBe(0);
	});

	// A process with nothing left to wait for ends by itself, quietly and with success, and one with a timer never ends.
	it.each([
		["and leaves nothing running", ""],
		["and keeps a timer running", "setInterval(() => undefined, 1000);"],
	])("says so and fails when a plugin's code never finishes loading %s", async (_what, code) => {
		const publisher = newPublisher("example-2026", "org.example");
		const { bytes } = await archiveOf(
			{ manifest: manifestOf("org.example.tick"), server: `${code} await new Promise(() => undefined);` },
			publisher,
		);

		const outcome = await runPluginCommand(["install", "-"], {
			env: { DATABASE_URL: database.url, REDIS_URL: redisUrl, PLUGIN_TRUSTED_KEYS: trustedKeysText([publisher]) },
			input: bytes,
		});

		expect(failureOf(outcome)).toContain("org.example.tick");
		await expect(postgres.db.$count(plugins, eq(plugins.id, "org.example.tick"))).resolves.toBe(0);
	});

	it("installs a plugin beside one whose code never finishes loading, which every process leaves out too", async () => {
		const publisher = newPublisher("example-2026", "org.example");
		const endless = await archiveOf({ manifest: manifestOf("org.example.tock"), server: "await new Promise(() => undefined);" }, publisher);
		await writePluginRows(postgres.db, { id: "org.example.tock", archive: endless });
		const { bytes } = await archiveOf({ manifest: manifestOf("org.example.tack") }, publisher);

		const { status, stdout, stderr } = await runPluginCommand(["install", "-"], {
			env: { DATABASE_URL: database.url, REDIS_URL: redisUrl, PLUGIN_TRUSTED_KEYS: trustedKeysText([publisher]) },
			input: bytes,
		});

		expect(status, stderr).toBe(0);
		expect(stdout).toContain("Installed org.example.tack 1.0.0");
	});
});
