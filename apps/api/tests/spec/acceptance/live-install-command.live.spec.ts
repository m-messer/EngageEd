import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { plugins, pluginVersions } from "@engageed/db";
import type { ArchiveFiles } from "@engageed/plugin-archive";
import { buildPlugin } from "@engageed/plugin-archive/build";
import { PLUGINS_CHANGED_CHANNEL, pluginsChangedMessageSchema } from "@engageed/shared";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { archiveOf, manifestOf, newPublisher, recompressed, signedArchiveOf, trustedKeysText } from "../../support/plugin-archives";
import { type CommandOptions, type CommandOutcome, failureOf, runPluginCommand } from "../../support/plugin-command";
import {
	closedPort,
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// F15, slice store: an admin installs the sample plugin of
// examples/plugins/rating, built and signed as another publisher's would be,
// with the plugins command (ADR-016), against live Postgres and Valkey.
// The command is a CommonJS process like the API, so this also shows that
// real server code loads there.
//
// Creates and drops a throwaway database; skipped when either service does
// not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

const RATING_ID = "org.example.rating";
const publisher = newPublisher("example-2026", "org.example");

describe.runIf(servicesRequired && !reachable)("the plugins command (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

describe.skipIf(!reachable)("the plugins command against live services", { timeout: 60_000 }, () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let folder: string;
	let ratingFiles: ArchiveFiles;
	let ratingFile: string;
	let ratingBytes: Uint8Array;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		folder = mkdtempSync(join(tmpdir(), "engageed-command-"));
		ratingFiles = await buildPlugin({ root: resolve(import.meta.dirname, "../../../../../examples/plugins/rating") });
		ratingBytes = await signedArchiveOf(ratingFiles, publisher);
		ratingFile = join(folder, "rating.tgz");
		writeFileSync(ratingFile, ratingBytes);
	}, 60_000);

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
		if (folder !== undefined) {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	beforeEach(async () => {
		await postgres.db.delete(plugins);
	});

	/** Runs the command against the test services, trusting the sample's publisher. */
	function run(args: readonly string[], { env, ...options }: CommandOptions = {}): Promise<CommandOutcome> {
		return runPluginCommand(args, {
			...options,
			env: { DATABASE_URL: database.url, REDIS_URL: redisUrl, PLUGIN_TRUSTED_KEYS: trustedKeysText([publisher]), ...env },
		});
	}

	/** Checks that a command worked and gives what it printed, without the last line break. */
	function outputOf({ status, stdout, stderr }: CommandOutcome): string {
		expect(status, stderr).toBe(0);
		return stdout.trim();
	}

	it("installs the sample plugin, lists it, turns it off and on, and removes it", async () => {
		expect(outputOf(await run(["list"]))).toBe("No plugins are installed.");

		const installed = outputOf(await run(["install", ratingFile]));
		expect(installed).toContain(RATING_ID);
		expect(installed).toContain("1.0.0");
		const listed = outputOf(await run(["list"]));
		expect(listed.split("\n")).toHaveLength(1);
		expect(listed).toContain(RATING_ID);
		expect(listed).toContain("1.0.0");
		expect(listed).toContain("enabled");

		outputOf(await run(["disable", RATING_ID]));
		expect(outputOf(await run(["list"]))).toContain("disabled");
		outputOf(await run(["enable", RATING_ID]));
		expect(outputOf(await run(["list"]))).toContain("enabled");

		expect(failureOf(await run(["remove", RATING_ID]))).toContain("disable");
		outputOf(await run(["disable", RATING_ID]));
		outputOf(await run(["remove", RATING_ID]));
		expect(outputOf(await run(["list"]))).toBe("No plugins are installed.");
	});

	it("reads an archive from standard input", async () => {
		expect(outputOf(await run(["install", "-"], { input: ratingBytes }))).toContain(RATING_ID);

		const [version] = await postgres.db.select().from(pluginVersions);
		expect(Buffer.from(version.archive).equals(ratingBytes)).toBe(true);
	});

	it("says so when the same files are installed already, compressed differently", async () => {
		outputOf(await run(["install", ratingFile]));

		const again = outputOf(await run(["install", "-"], { input: recompressed(ratingBytes) }));

		expect(again).toContain("already installed");
	});

	it("announces a change to the running processes", async () => {
		// Valkey's pub/sub ignores logical databases, so specs running at the same
		// time announce their own installs here too, the sample plugin's
		// included. This one installs a plugin no other spec does.
		const announcedId = "org.example.announced";
		const { bytes } = await archiveOf({ manifest: manifestOf(announcedId) }, publisher);
		const subscriber = new Redis(redisUrl);
		const messages: string[] = [];
		try {
			subscriber.on("message", (_channel, message) => messages.push(message));
			await subscriber.subscribe(PLUGINS_CHANGED_CHANNEL);

			outputOf(await run(["install", "-"], { input: bytes }));

			const ownAnnouncements = () =>
				messages
					.map((message) => pluginsChangedMessageSchema.parse(JSON.parse(message)))
					.filter(({ pluginId }) => pluginId === announcedId);
			await expect.poll(ownAnnouncements).toEqual([{ pluginId: announcedId }]);
		} finally {
			subscriber.disconnect();
		}
	});

	it("succeeds when Valkey does not answer, saying that running processes pick the change up within 30 seconds", async () => {
		const output = outputOf(await run(["install", ratingFile], { env: { REDIS_URL: `redis://127.0.0.1:${await closedPort()}` } }));

		expect(output).toContain(RATING_ID);
		expect(output).toContain("30 seconds");
		await expect(postgres.db.$count(plugins)).resolves.toBe(1);
	});

	it("fails with the refusal's own sentence, and writes nothing", async () => {
		const { bytes } = await archiveOf({ manifest: manifestOf("org.example.tick"), web: 'import "zod";' }, publisher);

		const sentence = failureOf(await run(["install", "-"], { input: bytes }));

		expect(sentence).toContain("web.mjs");
		expect(sentence).toContain("zod");
		await expect(postgres.db.$count(plugins)).resolves.toBe(0);
	});

	it("names a plugin that is not installed", async () => {
		expect(failureOf(await run(["enable", "org.example.tock"]))).toContain("org.example.tock");
	});
});
