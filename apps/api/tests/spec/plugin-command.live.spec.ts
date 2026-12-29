import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { archiveOf, manifestOf, newPublisher, trustedKeysText } from "../support/plugin-archives";
import { runPluginCommand } from "../support/plugin-command";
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

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
	});

	afterAll(async () => {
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
});
