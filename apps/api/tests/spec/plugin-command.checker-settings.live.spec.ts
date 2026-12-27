import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { plugins } from "@engageed/db";
import { createPostgres, type Postgres } from "../../src/services/postgres";
import { checkerArguments, serverCheckedArchive } from "../support/checker-settings";
import { newPublisher, trustedKeysText } from "../support/plugin-archives";
import { type CommandOptions, type CommandOutcome, failureOf, runPluginCommand } from "../support/plugin-command";
import { closedPort, createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../support/services";

// F15, slice checker-settings: an admin gives an installed plugin's checker
// its settings with the plugins command, `install <file> --checker KEY=value`,
// and changes them with `configure <id> --checker KEY=value` (ADR-016),
// criterion C1. Valkey is out of reach on purpose: announcing reaches every
// spec's subscribers, and the store's own spec checks what is announced.
//
// Creates and drops a throwaway database; skipped when Postgres does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

const PLUGIN_ID = "org.example.tick";
const ALLOWED_URL = "http://checker.example.org:9000/check";
/** A value that must never be printed. */
const SECRET = "s3cret-token-value";
const publisher = newPublisher("example-2026", "org.example");

describe.runIf(servicesRequired && !reachable)("the plugins command's checker settings (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("the plugins command's checker settings", { timeout: 60_000 }, () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let redisUrl: string;
	let archive: Uint8Array;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redisUrl = `redis://127.0.0.1:${await closedPort()}`;
		archive = (await serverCheckedArchive(PLUGIN_ID, publisher)).bytes;
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	beforeEach(async () => {
		await postgres.db.delete(plugins);
	});

	/** Runs the command against the test database, trusting the publisher and allowing one checker host. */
	function run(args: readonly string[], { env, ...options }: CommandOptions = {}): Promise<CommandOutcome> {
		return runPluginCommand(args, {
			...options,
			env: {
				DATABASE_URL: database.url,
				REDIS_URL: redisUrl,
				PLUGIN_TRUSTED_KEYS: trustedKeysText([publisher]),
				PLUGIN_CHECKER_HOSTS: "checker.example.org",
				...env,
			},
		});
	}

	/** Checks that a command worked and gives what it printed. */
	function outputOf({ status, stdout, stderr }: CommandOutcome): string {
		expect(status, stderr).toBe(0);
		return stdout.trim();
	}

	async function storedSettings(): Promise<unknown> {
		const [row] = await postgres.db.select().from(plugins).where(eq(plugins.id, PLUGIN_ID));
		return (row as Record<string, unknown> | undefined)?.checkerSettings;
	}

	it("installs a plugin with its checker's settings, printing none of their values", async () => {
		const output = outputOf(await run(["install", "-", ...checkerArguments({ URL: ALLOWED_URL, TOKEN: SECRET })], { input: archive }));

		expect(output).toContain(`Installed ${PLUGIN_ID} 1.0.0`);
		expect(output).not.toContain(SECRET);
		expect(output).not.toContain(ALLOWED_URL);
		expect(await storedSettings()).toEqual({ URL: ALLOWED_URL, TOKEN: SECRET });
	});

	it("takes the settings before the file as well as after it", async () => {
		outputOf(await run(["install", ...checkerArguments({ TOKEN: SECRET }), "-"], { input: archive }));

		expect(await storedSettings()).toEqual({ TOKEN: SECRET });
	});

	it("keeps a value whole that holds an equals sign of its own", async () => {
		const url = "http://checker.example.org/check?pool=a&mode=b";

		outputOf(await run(["install", "-", "--checker", `URL=${url}`], { input: archive }));

		expect(await storedSettings()).toEqual({ URL: url });
	});

	it("refuses each mistake with a sentence of its own, writing nothing and printing no value", async () => {
		const mistakes: [string, string[]][] = [
			["malformed", ["--checker", `TOKEN${SECRET}`]],
			["repeated", ["--checker", `TOKEN=${SECRET}`, "--checker", `TOKEN=${SECRET}2`]],
			["unknown", ["--checker", `PASSWORD=${SECRET}`]],
			["host not allowed", ["--checker", `URL=http://admin:${SECRET}@checker.elsewhere.example/check`]],
		];
		const sentences = new Map<string, string>();
		for (const [mistake, settingsArguments] of mistakes) {
			const sentence = failureOf(await run(["install", "-", ...settingsArguments], { input: archive }));
			expect(sentence, mistake).not.toContain(SECRET);
			sentences.set(mistake, sentence);
			await expect(postgres.db.$count(plugins), mistake).resolves.toBe(0);
		}

		expect(new Set(sentences.values()).size).toBe(mistakes.length);
		expect(sentences.get("unknown")).toContain("PASSWORD");
		expect(sentences.get("host not allowed")).toContain("PLUGIN_CHECKER_HOSTS");
	});

	it("refuses every URL when PLUGIN_CHECKER_HOSTS is not set", async () => {
		const sentence = failureOf(await run(["install", "-", "--checker", `URL=${ALLOWED_URL}`], { input: archive, env: { PLUGIN_CHECKER_HOSTS: "" } }));

		expect(sentence).toContain("PLUGIN_CHECKER_HOSTS");
		await expect(postgres.db.$count(plugins)).resolves.toBe(0);
	});

	it("changes an installed plugin's settings, printing none of their values", async () => {
		outputOf(await run(["install", "-", ...checkerArguments({ URL: ALLOWED_URL })], { input: archive }));
		const otherUrl = "http://checker.example.org:9001/check";

		const output = outputOf(await run(["configure", PLUGIN_ID, ...checkerArguments({ URL: otherUrl, TOKEN: SECRET })]));

		expect(output).toContain(PLUGIN_ID);
		expect(output).toContain("without a restart");
		expect(output).not.toContain(SECRET);
		expect(output).not.toContain(otherUrl);
		expect(await storedSettings()).toEqual({ URL: otherUrl, TOKEN: SECRET });
	});

	it("refuses to configure with a host that is not allowed, keeping the settings it had", async () => {
		outputOf(await run(["install", "-", ...checkerArguments({ URL: ALLOWED_URL })], { input: archive }));

		const sentence = failureOf(await run(["configure", PLUGIN_ID, "--checker", `URL=http://checker.elsewhere.example/?token=${SECRET}`]));

		expect(sentence).toContain("PLUGIN_CHECKER_HOSTS");
		expect(sentence).not.toContain(SECRET);
		expect(await storedSettings()).toEqual({ URL: ALLOWED_URL });
	});

	// Review finding 2: a secret given in a file, so that no argument holds it.
	it("configures settings read from standard input with --checker-file -, with no argument holding a value", async () => {
		outputOf(await run(["install", "-", ...checkerArguments({ URL: ALLOWED_URL })], { input: archive }));
		const args = ["configure", PLUGIN_ID, "--checker", `URL=${ALLOWED_URL}`, "--checker-file", "-"];

		const output = outputOf(await run(args, { input: Buffer.from(`# the checker's token\nTOKEN = ${SECRET}\n`) }));

		expect(args.join(" ")).not.toContain(SECRET);
		expect(output).toContain(PLUGIN_ID);
		expect(output).not.toContain(SECRET);
		expect(await storedSettings()).toEqual({ URL: ALLOWED_URL, TOKEN: SECRET });
	});

	it("installs with settings read from a file, and clears them when configured with an empty one", async () => {
		const folder = mkdtempSync(join(tmpdir(), "engageed-checker-file-"));
		try {
			const settings = join(folder, "tick.env");
			const empty = join(folder, "empty.env");
			writeFileSync(settings, `URL=${ALLOWED_URL}\nTOKEN=${SECRET}\n`);
			writeFileSync(empty, "# none\n");

			outputOf(await run(["install", "-", "--checker-file", settings], { input: archive }));
			expect(await storedSettings()).toEqual({ URL: ALLOWED_URL, TOKEN: SECRET });

			outputOf(await run(["configure", PLUGIN_ID, "--checker-file", empty]));
			expect(await storedSettings()).toEqual({});
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	it("names a plugin that is not installed when asked to configure it", async () => {
		expect(failureOf(await run(["configure", "org.example.tock", "--checker", `URL=${ALLOWED_URL}`]))).toContain("org.example.tock");
	});

	it("lists a plugin without printing its settings' values", async () => {
		outputOf(await run(["install", "-", ...checkerArguments({ URL: ALLOWED_URL, TOKEN: SECRET })], { input: archive }));

		const listed = outputOf(await run(["list"]));

		expect(listed).toContain(PLUGIN_ID);
		expect(listed).not.toContain(SECRET);
		expect(listed).not.toContain(ALLOWED_URL);
	});
});
