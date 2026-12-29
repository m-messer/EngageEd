import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { plugins } from "@engageed/db";
import { INSTALLED_PLUGINS_HEADER, UNKNOWN_QUESTION_TYPE } from "@engageed/shared";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import {
	checkerArguments,
	FAKE_CHECKER_HOST,
	type FakeChecker,
	serverCheckedArchive,
	startFakeChecker,
} from "../../support/checker-settings";
import { createdOnceKnown, createQuestion, expectJsonError, newCollection } from "../../support/classroom";
import type { SignedInInstructor } from "../../support/collections";
import { newPublisher, trustedKeysText } from "../../support/plugin-archives";
import { type CommandOutcome, failureOf, runPluginCommand } from "../../support/plugin-command";
import { writePluginRows } from "../../support/plugin-rows";
import {
	type ApiProcess,
	signInDirectly,
	startApi,
	START_TIMEOUT_MS,
	untilListening,
	valkeyDatabase,
	WITHIN_A_CHECK,
} from "../../support/processes";
import { valkeyDatabaseOf } from "../../support/valkey-databases";
import {
	closedPort,
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// F15, slice checker-settings: a running API checks an installed checked
// type's references with the checker its stored settings name, and with
// another once an admin changes them, with no restart (ADR-016), criterion
// C1, against live Postgres and Valkey. The API is a process started from
// src/index.ts and the command one run from src/plugins.ts; each checker is a
// server this spec runs. The command is given a Valkey that does not answer,
// as announcing would reach every other spec's subscribers, so the API finds
// each change at its periodic check, as it finds a missed announcement.
//
// Creates and drops throwaway databases, and keeps to a logical database of
// Valkey of its own; skipped when either service does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const VALKEY_DATABASE = valkeyDatabaseOf(import.meta.filename);
const redisUrl = valkeyDatabase(resolveTestRedisUrl(), VALKEY_DATABASE);
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

const TICK = "org.example.tick";
const TOCK = "org.example.tock";
const TECK = "org.example.teck";
/** A value that must never be printed. */
const SECRET = "s3cret-token-value";
const publisher = newPublisher("example-2026", "org.example");

/** Polls about once a second, so a poll that creates a question stays well inside a collection's limit. */
const EACH_SECOND_WITHIN_A_CHECK = { timeout: WITHIN_A_CHECK.timeout, interval: 1000 };

/** A question whose one reference the checker reads when it is saved. */
const checkedInput = (type: string) => ({ type, prompt: "Tick?", content: { references: [{ value: "x", name: "the answer" }] } });

describe.runIf(servicesRequired && !reachable)("installed checkers' settings in a running API (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

describe.skipIf(!reachable)("installed checkers' settings in a running API", { timeout: 180_000 }, () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let redis: Redis;
	let silentRedisUrl: string;
	let first: FakeChecker;
	let second: FakeChecker;
	const started: ApiProcess[] = [];

	/** What the API is given: the checker servers' host allowed, and a variable of the plugin's own, which stored settings go over key by key. */
	const environment = (databaseUrl: string): Record<string, string> => ({
		DATABASE_URL: databaseUrl,
		REDIS_URL: redisUrl,
		PLUGIN_TRUSTED_KEYS: trustedKeysText([publisher]),
		PLUGIN_CHECKER_HOSTS: FAKE_CHECKER_HOST,
		CHECKER_TICK_LABEL: "from-environment",
	});

	/** Runs the plugins command as an admin beside the API, with Valkey out of reach. */
	function command(args: readonly string[], input?: Uint8Array): Promise<CommandOutcome> {
		return runPluginCommand(args, {
			input,
			env: {
				DATABASE_URL: database.url,
				REDIS_URL: silentRedisUrl,
				PLUGIN_TRUSTED_KEYS: trustedKeysText([publisher]),
				PLUGIN_CHECKER_HOSTS: FAKE_CHECKER_HOST,
			},
		});
	}

	function succeeded({ status, stdout, stderr }: CommandOutcome): string {
		expect(status, stderr).toBe(0);
		return stdout;
	}

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = new Redis(redisUrl);
		silentRedisUrl = `redis://127.0.0.1:${await closedPort()}`;
		[first, second] = await Promise.all([startFakeChecker("first"), startFakeChecker("second")]);
	});

	afterAll(async () => {
		await Promise.all(started.map((api) => api.kill()));
		await redis?.flushdb();
		redis?.disconnect();
		await Promise.all([first?.close(), second?.close()]);
		await postgres?.close();
		await database?.drop();
	});

	describe("with an API running", () => {
		let api: ApiProcess;
		let ada: SignedInInstructor;

		beforeAll(async () => {
			api = await startApi(environment(database.url));
			started.push(api);
			await untilListening(api);
			ada = await signInDirectly(postgres, redis, "Ada");
		}, START_TIMEOUT_MS);

		it("C1: checks an installed type's references with the checker its settings name, then with another once they change, with nothing restarted", async () => {
			const collectionId = await newCollection(api.url, ada);
			expectJsonError(await createQuestion(api.url, ada, collectionId, checkedInput(TICK)), 400, UNKNOWN_QUESTION_TYPE);
			const { bytes } = await serverCheckedArchive(TICK, publisher);

			succeeded(await command(["install", "-", ...checkerArguments({ URL: first.url })], bytes));

			await createdOnceKnown(api.url, ada, collectionId, checkedInput(TICK), EACH_SECOND_WITHIN_A_CHECK);
			expect(first.calls.length).toBeGreaterThan(0);
			expect(first.calls.at(-1)).toEqual({ kind: "check", options: { URL: first.url, LABEL: "from-environment" } });
			const digest = (await request(api.url).get("/api/plugins")).headers[INSTALLED_PLUGINS_HEADER.toLowerCase()];
			expect(digest).toBeDefined();

			succeeded(await command(["configure", TICK, ...checkerArguments({ URL: second.url, LABEL: "from-settings" })]));

			await expect
				.poll(async () => {
					const created = await createQuestion(api.url, ada, collectionId, checkedInput(TICK));
					expect(created.status, created.text).toBe(201);
					return second.calls.length;
				}, EACH_SECOND_WITHIN_A_CHECK)
				.toBeGreaterThan(0);
			expect(second.calls.at(-1)).toEqual({ kind: "check", options: { URL: second.url, LABEL: "from-settings" } });
			// Browsers have nothing to fetch for a change of settings, and the digest is public, so it covers none of them.
			expect((await request(api.url).get("/api/plugins")).headers[INSTALLED_PLUGINS_HEADER.toLowerCase()]).toBe(digest);
			expect(api.isRunning(), api.output()).toBe(true);
		});

		it("C1: refuses at install a URL whose host is not allowed, and the running API never has the type", async () => {
			const { bytes } = await serverCheckedArchive(TOCK, publisher, { envName: "TOCK" });

			const sentence = failureOf(await command(["install", "-", "--checker", `URL=http://checker.elsewhere.example/?token=${SECRET}`], bytes));

			expect(sentence).toContain("PLUGIN_CHECKER_HOSTS");
			expect(sentence).not.toContain(SECRET);
			const installed = await postgres.db.select({ id: plugins.id }).from(plugins);
			expect(installed.map(({ id }) => id)).not.toContain(TOCK);
			const collectionId = await newCollection(api.url, ada);
			expectJsonError(await createQuestion(api.url, ada, collectionId, checkedInput(TOCK)), 400, UNKNOWN_QUESTION_TYPE);
		});
	});

	// As a stored archive is verified on every load, stored settings are checked against the hosts on every load too.
	it("leaves out of a process that starts with it a plugin whose stored URL names a host no longer allowed, naming it and never the URL", async () => {
		const own = await createMigratedTestDatabase(resolved.url ?? "");
		const ownPostgres = createPostgres(own.url);
		try {
			const archive = await serverCheckedArchive(TECK, publisher, { envName: "TECK" });
			await writePluginRows(ownPostgres.db, {
				id: TECK,
				archive,
				checkerSettings: { URL: `http://checker.elsewhere.example/?token=${SECRET}` },
			});
			const api = await startApi(environment(own.url));
			started.push(api);
			await untilListening(api);
			const bob = await signInDirectly(ownPostgres, redis, "Bob");

			const collectionId = await newCollection(api.url, bob);
			// With no reference to check, so the type alone decides.
			expectJsonError(await createQuestion(api.url, bob, collectionId, { type: TECK, prompt: "Tick?", content: {} }), 400, UNKNOWN_QUESTION_TYPE);

			expect(api.output()).toContain(TECK);
			expect(api.output()).not.toContain(SECRET);
		} finally {
			await ownPostgres.close();
			await own.drop();
		}
	});
});
