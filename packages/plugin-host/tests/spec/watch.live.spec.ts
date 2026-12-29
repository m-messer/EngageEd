import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { plugins } from "@engageed/db";
import { SHORT_TYPE } from "@engageed/plugin-sdk/testing";
import { PLUGINS_CHANGED_CHANNEL, type PluginsChangedMessage } from "@engageed/shared";
import {
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../../../apps/api/tests/support/services.js";
import { createInstalledPluginSource, type PluginWatch, watchInstalledPlugins } from "../../src/index.js";
import { openTestDatabase, type TestDatabase, writePlugin } from "../support/database.js";
import { hostOver, idsIn, pluginArchive, type TestHost, TICK, TOCK } from "../support/plugins.js";

// F15, slice registry: two processes' hosts picking up installed plugins
// through a real Postgres and Valkey (ADR-016), the parts of criteria S1 and
// S3 that need no app.
//
// Creates and drops a throwaway database; skipped when Postgres or Valkey
// does not answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

/** Long enough to write a plugin while the connection is cut. */
const RECONNECT_AFTER_MS = 2000;

/** Well under the periodic check's interval, so what happens within it was not the check's doing. */
const PROMPTLY = { timeout: 10_000, interval: 20 };

describe.runIf(servicesRequired && !reachable)("watching installed plugins (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

describe.skipIf(!reachable)("watching installed plugins through a live Postgres and Valkey", { timeout: 30_000 }, () => {
	let database: TestDatabase;
	let publisherConnection: Redis;
	let connections: Redis[];
	let watches: PluginWatch[];

	/** One process: a host over the database, watching on a connection of its own. */
	async function startProcess(): Promise<TestHost & { subscriber: Redis; subscriberId: number }> {
		const testHost = hostOver(createInstalledPluginSource(database.db));
		const subscriber = new Redis(redisUrl, { retryStrategy: () => RECONNECT_AFTER_MS });
		subscriber.on("error", () => undefined);
		connections.push(subscriber);
		// Asked for now, since a subscribed connection takes no other command.
		const subscriberId = await subscriber.client("ID");
		watches.push(await watchInstalledPlugins(testHost.host, subscriber));
		return { ...testHost, subscriber, subscriberId };
	}

	/** How many connections Valkey has subscribed to the channel. Others may be, so a test counts from what it found. */
	const subscriptions = async (): Promise<number> => Number((await publisherConnection.pubsub("NUMSUB", PLUGINS_CHANGED_CHANNEL))[1]);

	const announce = (pluginId: string) =>
		publisherConnection.publish(PLUGINS_CHANGED_CHANNEL, JSON.stringify({ pluginId } satisfies PluginsChangedMessage));

	beforeAll(async () => {
		database = await openTestDatabase(resolved.url ?? "");
		publisherConnection = new Redis(redisUrl);
	});

	afterAll(async () => {
		publisherConnection?.disconnect();
		await database?.close();
	});

	beforeEach(async () => {
		await database.db.delete(plugins);
		connections = [];
		watches = [];
	});

	afterEach(() => {
		for (const watch of watches) {
			watch.stop();
		}
		for (const connection of connections) {
			connection.disconnect();
		}
	});

	it("starts with what is installed, and every process follows an announced change to the same digest", async () => {
		await writePlugin(database.db, [await pluginArchive(TICK)], { createdAt: new Date("2026-01-01T00:00:00Z") });
		const before = await subscriptions();
		const processes = [await startProcess(), await startProcess()];
		expect(processes.map(({ host }) => idsIn(host))).toEqual([
			[SHORT_TYPE, TICK],
			[SHORT_TYPE, TICK],
		]);
		await vi.waitFor(async () => expect(await subscriptions()).toBe(before + 2), PROMPTLY);

		await writePlugin(database.db, [await pluginArchive(TOCK)]);
		await announce(TOCK);

		await vi.waitFor(() => {
			for (const { host } of processes) {
				expect(idsIn(host)).toEqual([SHORT_TYPE, TICK, TOCK]);
			}
		}, PROMPTLY);
		expect(processes[0].host.current().digest).toBe(processes[1].host.current().digest);
	});

	it("finds a change whose announcement was lost while its connection was cut, as soon as it is back", async () => {
		const tick = await pluginArchive(TICK);
		const before = await subscriptions();
		const { host, subscriber, subscriberId } = await startProcess();
		await vi.waitFor(async () => expect(await subscriptions()).toBe(before + 1), PROMPTLY);

		const closed = new Promise((resolve) => subscriber.once("close", resolve));
		await publisherConnection.client("KILL", "ID", subscriberId);
		await closed;
		// Written while nobody listens, and never announced again.
		await writePlugin(database.db, [tick]);
		expect(subscriber.status).not.toBe("ready");

		await vi.waitFor(() => expect(idsIn(host)).toEqual([SHORT_TYPE, TICK]), PROMPTLY);
	});

	it("leaves the connection open, and unsubscribed, when it stops", async () => {
		const before = await subscriptions();
		const { subscriber } = await startProcess();
		await vi.waitFor(async () => expect(await subscriptions()).toBe(before + 1), PROMPTLY);

		watches[0].stop();

		await vi.waitFor(async () => expect(await subscriptions()).toBe(before), PROMPTLY);
		expect(subscriber.status).toBe("ready");
	});
});
