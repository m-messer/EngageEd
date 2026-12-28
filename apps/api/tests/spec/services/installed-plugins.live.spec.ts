import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import { collections, databaseNow, plugins, pluginVersions, questions, sessions, users } from "@engageed/db";
import { signedText } from "@engageed/plugin-archive";
import { mcqServerPlugin, PLUGINS } from "@engageed/plugins";
import { PLUGINS_CHANGED_CHANNEL, pluginsChangedMessageSchema } from "@engageed/shared";
import { loadConfig } from "../../../src/config";
import { DependencyUnavailableError } from "../../../src/services/errors";
import {
	createInstalledPluginStore,
	type InstalledPluginStore,
	PluginInstallError,
	type PluginInstallErrorCode,
} from "../../../src/services/installed-plugins";
import { createLiveSessionStore } from "../../../src/services/live-sessions";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { randomJoinCode } from "../../support/live-sessions";
import { pinHead } from "../../support/pins";
import {
	archiveOf,
	hasRun,
	manifestOf,
	newPublisher,
	type PluginSource,
	type Publisher,
	recompressed,
	signedArchiveOf,
	type TestArchive,
} from "../../support/plugin-archives";
import { closedPort, createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../support/services";

// F15, slice store: installing, listing, enabling, disabling and removing
// plugins (ADR-016), criteria I1 to I3, by calling the service the command
// calls. Whether an archive's code may run is tested with the loader, in
// packages/plugin-archive; here a refusal is tested for what it leaves in
// the database, which is nothing.
//
// Creates and drops a throwaway database; skipped when Postgres does not
// answer, unless REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

const PLUGIN_ID = "org.example.tick";
const OTHER_ID = "org.example.tock";

/** Signs every plugin under org.example. */
const publisher = newPublisher("example-2026", "org.example");
/** Trusted too, for the namespace of the bundled plugins. */
const insider = newPublisher("insider-2026", "io.github.m-messer.engageed");
/** Not trusted. */
const stranger = newPublisher("stranger-2026", "org.example");

const tick = (changes: Partial<PluginSource> = {}, version = "1.0.0"): Promise<TestArchive> =>
	archiveOf({ manifest: manifestOf(PLUGIN_ID, version), ...changes }, publisher);

type Announced = { channel: string; message: string };

describe.runIf(servicesRequired && !reachable)("installed plugins (Postgres required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres did not answer");
	});
});

describe.skipIf(!reachable)("installed plugins against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let store: InstalledPluginStore;
	let announced: Announced[];

	/** A store that trusts the publishers, and records what it announces. */
	function storeTrusting(publishers: readonly Publisher[], over: Postgres = postgres): InstalledPluginStore {
		return createInstalledPluginStore(over.db, {
			config: { ...loadConfig({}), pluginTrustedKeys: publishers.map(({ trustedKey }) => trustedKey) },
			redis: {
				publish: async (channel, message) => {
					announced.push({ channel, message });
				},
			},
		});
	}

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	beforeEach(async () => {
		// A question belongs to an instructor and goes with them; a version goes with its plugin.
		await postgres.db.delete(users);
		await postgres.db.delete(plugins);
		announced = [];
		store = storeTrusting([publisher, insider]);
	});

	/** Every row of both tables. */
	async function stored() {
		return {
			plugins: await postgres.db.select().from(plugins).orderBy(asc(plugins.id)),
			versions: await postgres.db.select().from(pluginVersions).orderBy(asc(pluginVersions.pluginId), asc(pluginVersions.version)),
		};
	}

	const pluginRow = async (id = PLUGIN_ID) => (await postgres.db.select().from(plugins).where(eq(plugins.id, id)))[0];

	/** Runs something that must be refused, checks that it wrote and announced nothing, and gives the refusal. */
	async function refusal(action: () => Promise<unknown>): Promise<Error> {
		const before = await stored();
		const announcedBefore = announced.length;
		let thrown: unknown;
		try {
			await action();
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		const refused = thrown as Error;
		expect(refused.message.endsWith("."), refused.message).toBe(true);
		expect(refused.message.split("\n")).toHaveLength(1);
		expect(await stored()).toEqual(before);
		expect(announced).toHaveLength(announcedBefore);
		return refused;
	}

	/** Checks that something is refused by the store for the reason, and gives the message. */
	async function storeRefusal(code: PluginInstallErrorCode, action: () => Promise<unknown>): Promise<string> {
		const refused = await refusal(action);
		expect(refused).toBeInstanceOf(PluginInstallError);
		expect((refused as PluginInstallError).code).toBe(code);
		return refused.message;
	}

	describe("install (I1)", () => {
		it("installs an archive, enabled, lists it, and keeps its bytes and the hash of its signed text", async () => {
			const { bytes, files } = await tick();

			await expect(store.install(bytes)).resolves.toEqual({
				id: PLUGIN_ID,
				version: "1.0.0",
				outcome: "installed",
				announcement: "sent",
			});

			await expect(store.list()).resolves.toEqual([{ id: PLUGIN_ID, version: "1.0.0", enabled: true }]);
			const { versions } = await stored();
			expect(versions).toHaveLength(1);
			expect(versions[0]).toMatchObject({ pluginId: PLUGIN_ID, version: "1.0.0" });
			expect(Buffer.from(versions[0].archive).equals(bytes)).toBe(true);
			expect(versions[0].signedTextSha256).toBe(createHash("sha256").update(signedText(files)).digest("hex"));
		});

		it("lists none before any is installed, then each in the order they were installed", async () => {
			await expect(store.list()).resolves.toEqual([]);
			await store.install((await archiveOf({ manifest: manifestOf(OTHER_ID) }, publisher)).bytes);
			await store.install((await tick()).bytes);
			// An upgrade keeps its place.
			await store.install((await archiveOf({ manifest: manifestOf(OTHER_ID, "1.1.0") }, publisher)).bytes);

			expect((await store.list()).map(({ id, version }) => [id, version])).toEqual([
				[OTHER_ID, "1.1.0"],
				[PLUGIN_ID, "1.0.0"],
			]);
		});

		it.each([
			["the same bytes", (bytes: Uint8Array) => bytes],
			["the same files compressed another way", recompressed],
		])("changes and announces nothing for %s again, and says so", async (_what, again) => {
			const { bytes } = await tick();
			await store.install(bytes);
			const before = await stored();
			const second = again(bytes);
			expect(Buffer.from(second).equals(bytes)).toBe(second === bytes);

			await expect(store.install(second)).resolves.toEqual({
				id: PLUGIN_ID,
				version: "1.0.0",
				outcome: "unchanged",
				announcement: "not_needed",
			});

			expect(await stored()).toEqual(before);
			expect(announced).toHaveLength(1);
		});

		it("refuses other files for a version that is installed, even one no longer active", async () => {
			await store.install((await tick()).bytes);
			const other = await tick();

			const message = await storeRefusal("different_files", () => store.install(other.bytes));
			expect(message).toContain(PLUGIN_ID);
			expect(message).toContain("1.0.0");

			await store.install((await tick({}, "1.1.0")).bytes);
			await storeRefusal("different_files", () => store.install(other.bytes));
		});
	});

	describe("install: upgrades", () => {
		it("makes the new version active and leaves the old version's row as it was", async () => {
			await store.install((await tick()).bytes);
			const before = await stored();

			await expect(store.install((await tick({}, "1.1.0")).bytes)).resolves.toMatchObject({
				version: "1.1.0",
				outcome: "replaced",
				announcement: "sent",
			});

			const after = await stored();
			expect(after.versions.map(({ version }) => version)).toEqual(["1.0.0", "1.1.0"]);
			expect(after.versions[0]).toEqual(before.versions[0]);
			expect(after.plugins).toHaveLength(1);
			expect(after.plugins[0]).toMatchObject({ activeVersion: "1.1.0", enabled: true, createdAt: before.plugins[0].createdAt });
			expect(after.plugins[0].updatedAt.getTime()).toBeGreaterThan(before.plugins[0].updatedAt.getTime());
		});

		it("goes back to a version it still has, without writing that version again", async () => {
			const first = await tick();
			await store.install(first.bytes);
			await store.install((await tick({}, "1.1.0")).bytes);
			const before = await stored();

			await expect(store.install(first.bytes)).resolves.toMatchObject({ version: "1.0.0", outcome: "replaced" });

			expect((await pluginRow()).activeVersion).toBe("1.0.0");
			expect((await stored()).versions).toEqual(before.versions);
		});

		it("leaves a disabled plugin disabled", async () => {
			await store.install((await tick()).bytes);
			await store.disable(PLUGIN_ID);

			await store.install((await tick({}, "1.1.0")).bytes);

			await expect(store.list()).resolves.toEqual([{ id: PLUGIN_ID, version: "1.1.0", enabled: false }]);
		});

		it("takes a version that reads newer content, then refuses one that reads only older, stored or not", async () => {
			const old = await tick();
			await store.install(old.bytes);
			await store.install((await tick({ contentVersion: 3 }, "2.0.0")).bytes);

			for (const { bytes } of [old, await tick({ contentVersion: 2 }, "2.1.0")]) {
				const message = await storeRefusal("older_content", () => store.install(bytes));
				expect(message).toContain(PLUGIN_ID);
			}
			await expect(store.install((await tick({ contentVersion: 3 }, "2.2.0")).bytes)).resolves.toMatchObject({ outcome: "replaced" });
		});

		it("does not count a plugin's own checker name against its next version", async () => {
			await store.install((await tick({ envName: "TICK" })).bytes);

			await expect(store.install((await tick({ envName: "TICK" }, "1.1.0")).bytes)).resolves.toMatchObject({ outcome: "replaced" });
		});

		// Without the active version's code nobody can say whether the new one reads what is stored.
		it("refuses to replace an active version whose key is no longer trusted, and names it", async () => {
			const oldPublisher = newPublisher("example-2025", "org.example");
			const { bytes, label } = await archiveOf({ manifest: manifestOf(PLUGIN_ID) }, oldPublisher);
			await storeTrusting([oldPublisher]).install(bytes);
			expect(hasRun(label)).toBe(true);

			const next = await tick({}, "1.1.0");
			const message = await storeRefusal("active_version_unreadable", () => store.install(next.bytes));

			expect(message).toContain(PLUGIN_ID);
			expect(message).toContain("1.0.0");
			await expect(storeTrusting([oldPublisher, publisher]).install(next.bytes)).resolves.toMatchObject({ outcome: "replaced" });
		});
	});

	describe("install: refusals (I2)", () => {
		it("refuses everything while no key is trusted, naming the setting", async () => {
			const { bytes, label } = await tick();

			const message = await storeRefusal("no_trusted_keys", () => storeTrusting([]).install(bytes));

			expect(message).toContain("PLUGIN_TRUSTED_KEYS");
			expect(hasRun(label)).toBe(false);
		});

		it.each([
			["bytes that are no archive", "unreadable", async () => ({ bytes: new TextEncoder().encode("not an archive"), label: "none" })],
			["a key that is not trusted", "unknown_key", () => archiveOf({ manifest: manifestOf(PLUGIN_ID) }, stranger)],
			["a key trusted for other plugins", "key_not_for_plugin", () => archiveOf({ manifest: manifestOf(PLUGIN_ID) }, insider)],
			[
				"files changed since they were signed",
				"signature_mismatch",
				() =>
					archiveOf(
						{ manifest: manifestOf(PLUGIN_ID) },
						{ ...publisher, signingKey: { ...stranger.signingKey, keyId: publisher.signingKey.keyId } },
					),
			],
		])("refuses %s, and runs none of it", async (_what, code, makeArchive) => {
			const { bytes, label } = await makeArchive();

			const refused = await refusal(() => store.install(bytes));

			expect(refused).toMatchObject({ name: "PluginArchiveError", code });
			expect(hasRun(label)).toBe(false);
		});

		it.each([
			["an import the host does not give, in server.mjs", "import_not_allowed", { server: 'import "node:fs";' }],
			["an import the host does not give, in web.mjs", "import_not_allowed", { web: 'export const load = () => import("zod");' }],
		])("refuses %s, and runs none of it", async (_what, code, changes) => {
			const { bytes, label } = await tick(changes);

			const refused = await refusal(() => store.install(bytes));

			expect(refused).toMatchObject({ name: "PluginLoadError", code });
			expect(hasRun(label)).toBe(false);
		});

		it.each([
			["another major version of the contract", "^2.0.0"],
			["a range that is not one", "whenever"],
		])("refuses a plugin that requires %s, before running it", async (_what, requires) => {
			const { bytes, label } = await archiveOf({ manifest: manifestOf(PLUGIN_ID, "1.0.0", requires) }, publisher);

			const message = await storeRefusal("unsupported_contract", () => store.install(bytes));

			expect(message).toContain(requires);
			expect(hasRun(label)).toBe(false);
		});

		it("refuses a bundled plugin's id, whoever signs it, before running it", async () => {
			const { bytes, label } = await archiveOf({ manifest: manifestOf(mcqServerPlugin.manifest.id, "9.0.0") }, insider);

			const message = await storeRefusal("bundled_plugin", () => store.install(bytes));

			expect(message).toContain(mcqServerPlugin.manifest.id);
			expect(hasRun(label)).toBe(false);
		});

		it.each([
			["throws", "server_failed", 'throw new Error("words of its own");'],
			["has no default export", "not_a_plugin", "export const plugin = {};"],
			["gives another manifest", "manifest_differs", `export default { manifest: ${JSON.stringify(manifestOf(PLUGIN_ID, "3.0.0"))} };`],
		])("refuses server code that %s, repeating nothing of it", async (_what, code, server) => {
			const refused = await refusal(async () => store.install((await tick({ server })).bytes));

			expect(refused).toMatchObject({ name: "PluginLoadError", code });
			expect(refused.message).not.toContain("words of its own");
		});

		it.each([
			["whose type is not its id", { type: "org.example.other" }, "org.example.other"],
			["without a server part", { serverPart: false }, "server part"],
			["whose checker name is a bundled plugin's", { envName: bundledEnvName() }, bundledEnvName()],
			["whose checker name core keeps for itself", { envName: "TIMEOUT" }, "TIMEOUT"],
		])("refuses a plugin %s, as the registry does", async (_what, changes, named) => {
			const refused = await refusal(async () => store.install((await tick(changes)).bytes));

			expect(refused).toMatchObject({ name: "PluginRegistryError", pluginId: PLUGIN_ID });
			expect(refused.message).toContain(named);
		});

		it.each([true, false])("refuses a checker name an installed plugin has (enabled: %s)", async (enabled) => {
			await store.install((await archiveOf({ manifest: manifestOf(OTHER_ID), envName: "TOCK" }, publisher)).bytes);
			if (!enabled) {
				await store.disable(OTHER_ID);
			}

			const refused = await refusal(async () => store.install((await tick({ envName: "TOCK_EXTRA" })).bytes));

			expect(refused.name).toBe("PluginRegistryError");
			expect(refused.message).toContain(PLUGIN_ID);
			expect(refused.message).toContain(OTHER_ID);
		});

		it("refuses a checker whose options need a setting that is not given, naming the variable", async () => {
			const parseOptions = 'return { success: false, error: { issues: [{ path: ["URL"], message: "words of its own" }] } };';

			const refused = await refusal(async () => store.install((await tick({ envName: "TICK", parseOptions })).bytes));

			expect(refused.name).toBe("PluginRegistryError");
			expect(refused.message).toContain("CHECKER_TICK_URL");
			expect(refused.message).not.toContain("words of its own");
		});

		it("refuses a checker that cannot be made, repeating nothing it threw", async () => {
			const createChecker = 'throw new Error("words of its own");';

			const message = await storeRefusal("checker_failed", async () =>
				store.install((await tick({ envName: "TICK", createChecker })).bytes),
			);

			expect(message).toContain(PLUGIN_ID);
			expect(message).not.toContain("words of its own");
		});
	});

	// Anyone who can write to the database can change a row, and a key can be taken off the list.
	it("neither runs nor trips over an installed plugin whose stored archive no trusted key signed", async () => {
		await store.install((await archiveOf({ manifest: manifestOf(OTHER_ID) }, publisher)).bytes);
		const planted = await archiveOf({ manifest: manifestOf(OTHER_ID) }, stranger);
		await postgres.db.update(pluginVersions).set({ archive: planted.bytes }).where(eq(pluginVersions.pluginId, OTHER_ID));

		await expect(store.install((await tick()).bytes)).resolves.toMatchObject({ outcome: "installed" });

		expect(hasRun(planted.label)).toBe(false);
	});

	describe("enable, disable and remove", () => {
		it("turns a plugin off and on again, moving only its enabled flag and updated_at", async () => {
			await store.install((await tick()).bytes);
			const installed = await stored();

			await expect(store.disable(PLUGIN_ID)).resolves.toEqual({ changed: true, announcement: "sent" });
			const disabled = await stored();
			await expect(store.enable(PLUGIN_ID)).resolves.toEqual({ changed: true, announcement: "sent" });
			const enabled = await stored();

			expect(disabled.plugins[0]).toEqual({ ...installed.plugins[0], enabled: false, updatedAt: disabled.plugins[0].updatedAt });
			expect(enabled.plugins[0]).toEqual({ ...installed.plugins[0], enabled: true, updatedAt: enabled.plugins[0].updatedAt });
			expect(disabled.plugins[0].updatedAt.getTime()).toBeGreaterThan(installed.plugins[0].updatedAt.getTime());
			expect(enabled.plugins[0].updatedAt.getTime()).toBeGreaterThan(disabled.plugins[0].updatedAt.getTime());
			expect(enabled.versions).toEqual(installed.versions);
		});

		it("changes and announces nothing when the plugin is already so", async () => {
			await store.install((await tick()).bytes);
			const before = await stored();

			await expect(store.enable(PLUGIN_ID)).resolves.toEqual({ changed: false, announcement: "not_needed" });

			expect(await stored()).toEqual(before);
			expect(announced).toHaveLength(1);
		});

		it("refuses to remove an enabled plugin, saying to disable it first", async () => {
			await store.install((await tick()).bytes);

			const message = await storeRefusal("still_enabled", () => store.remove(PLUGIN_ID));

			expect(message).toContain("disable");
		});

		it("removes a disabled plugin with all its versions, and leaves its questions and other plugins", async () => {
			await store.install((await tick()).bytes);
			await store.install((await tick({}, "1.1.0")).bytes);
			await store.install((await archiveOf({ manifest: manifestOf(OTHER_ID) }, publisher)).bytes);
			const { questionId } = await sessionWithQuestion();
			const [question] = await postgres.db.select().from(questions).where(eq(questions.id, questionId));
			await store.disable(PLUGIN_ID);

			await expect(store.remove(PLUGIN_ID)).resolves.toEqual({ changed: true, announcement: "sent" });

			const after = await stored();
			expect(after.plugins.map(({ id }) => id)).toEqual([OTHER_ID]);
			expect(after.versions.map(({ pluginId }) => pluginId)).toEqual([OTHER_ID]);
			await expect(postgres.db.select().from(questions).where(eq(questions.id, questionId))).resolves.toEqual([question]);
		});

		it("installs a removed plugin again as new", async () => {
			const { bytes } = await tick();
			await store.install(bytes);
			await store.disable(PLUGIN_ID);
			await store.remove(PLUGIN_ID);

			await expect(store.install(bytes)).resolves.toMatchObject({ outcome: "installed" });

			await expect(store.list()).resolves.toEqual([{ id: PLUGIN_ID, version: "1.0.0", enabled: true }]);
		});

		it.each(["enable", "disable", "remove"] as const)("refuses to %s a plugin that is not installed, a bundled one included", async (action) => {
			for (const id of [OTHER_ID, mcqServerPlugin.manifest.id, "", "constructor"]) {
				await storeRefusal("not_installed", () => store[action](id));
			}
		});
	});

	/** A live session of a new collection with one question of the type, on screen if asked, as an instructor's would be. */
	async function sessionWithQuestion({ type = PLUGIN_ID, onScreen = false } = {}) {
		const db = postgres.db;
		const [{ id: ownerId }] = await db
			.insert(users)
			.values({ oidcIssuer: "https://idp.example.test", oidcSubject: randomUUID(), email: `${randomUUID()}@example.org`, displayName: "Ada" })
			.returning({ id: users.id });
		const [{ id: collectionId }] = await db.insert(collections).values({ ownerId, title: "Week 1" }).returning({ id: collections.id });
		const [{ id: questionId }] = await db
			.insert(questions)
			.values({ collectionId, type, position: 0, prompt: "How sure are you?", content: {} })
			.returning({ id: questions.id });
		const [{ id: sessionId }] = await db
			.insert(sessions)
			.values({
				ownerId,
				collectionId,
				joinCode: randomJoinCode(),
				startedAt: databaseNow(),
				currentQuestionId: onScreen ? questionId : null,
			})
			.returning({ id: sessions.id });
		await pinHead(db, sessionId, questionId);
		return { ownerId, sessionId, questionId };
	}

	describe("while a question of the type is on screen (I3)", () => {
		it("refuses an upgrade and disabling, whether the question is open or closed", async () => {
			await store.install((await tick()).bytes);
			const { ownerId, sessionId, questionId } = await sessionWithQuestion({ onScreen: true });
			const next = await tick({}, "1.1.0");

			const upgrade = await storeRefusal("on_screen", () => store.install(next.bytes));
			const disable = await storeRefusal("on_screen", () => store.disable(PLUGIN_ID));
			expect(upgrade).toContain(PLUGIN_ID);
			expect(disable).toContain(PLUGIN_ID);

			await createLiveSessionStore(postgres.db).closeQuestion(ownerId, sessionId, questionId);
			await storeRefusal("on_screen", () => store.install(next.bytes));
			await storeRefusal("on_screen", () => store.disable(PLUGIN_ID));
		});

		// The guard is no lock, so a question can come on screen as its plugin is disabled.
		it("refuses to remove a plugin that is already disabled", async () => {
			await store.install((await tick()).bytes);
			await store.disable(PLUGIN_ID);
			await sessionWithQuestion({ onScreen: true });

			await storeRefusal("on_screen", () => store.remove(PLUGIN_ID));
		});

		it.each([
			["the screen is cleared", (ownerId: string, sessionId: string) => createLiveSessionStore(postgres.db).setCurrentQuestion(ownerId, sessionId, null)],
			["the session ends", (ownerId: string, sessionId: string) => createLiveSessionStore(postgres.db).end(ownerId, sessionId)],
		])("allows all three once %s", async (_when, finish) => {
			await store.install((await tick()).bytes);
			const { ownerId, sessionId } = await sessionWithQuestion({ onScreen: true });
			await finish(ownerId, sessionId);

			await expect(store.install((await tick({}, "1.1.0")).bytes)).resolves.toMatchObject({ outcome: "replaced" });
			await expect(store.disable(PLUGIN_ID)).resolves.toMatchObject({ changed: true });
			await expect(store.remove(PLUGIN_ID)).resolves.toMatchObject({ changed: true });
		});

		it("still takes the same files again, which changes nothing", async () => {
			const { bytes } = await tick();
			await store.install(bytes);
			await sessionWithQuestion({ onScreen: true });

			await expect(store.install(bytes)).resolves.toMatchObject({ outcome: "unchanged" });
		});

		it("does not count a question of the type that is not on screen, nor one of another type that is", async () => {
			await store.install((await tick()).bytes);
			await sessionWithQuestion({ onScreen: false });
			await sessionWithQuestion({ type: mcqServerPlugin.type, onScreen: true });

			await expect(store.disable(PLUGIN_ID)).resolves.toMatchObject({ changed: true });
		});
	});

	describe("announcing", () => {
		it("publishes the plugin's id on the channel after each change", async () => {
			await store.install((await tick()).bytes);
			await store.install((await tick({}, "1.1.0")).bytes);
			await store.disable(PLUGIN_ID);
			await store.enable(PLUGIN_ID);
			await store.disable(PLUGIN_ID);
			await store.remove(PLUGIN_ID);

			expect(announced.map(({ channel }) => channel)).toEqual(Array.from({ length: 6 }, () => PLUGINS_CHANGED_CHANNEL));
			for (const { message } of announced) {
				expect(pluginsChangedMessageSchema.parse(JSON.parse(message))).toEqual({ pluginId: PLUGIN_ID });
			}
		});

		it("publishes only once other connections see the change", async () => {
			const seen: unknown[] = [];
			const watching = createInstalledPluginStore(postgres.db, {
				config: { ...loadConfig({}), pluginTrustedKeys: [publisher.trustedKey] },
				redis: {
					publish: async () => {
						seen.push((await stored()).plugins.map(({ activeVersion, enabled }) => ({ activeVersion, enabled })));
					},
				},
			});

			await watching.install((await tick()).bytes);
			await watching.disable(PLUGIN_ID);
			await watching.remove(PLUGIN_ID);

			expect(seen).toEqual([[{ activeVersion: "1.0.0", enabled: true }], [{ activeVersion: "1.0.0", enabled: false }], []]);
		});

		it("keeps a change it could not announce, and says so", async () => {
			const unheard = createInstalledPluginStore(postgres.db, {
				config: { ...loadConfig({}), pluginTrustedKeys: [publisher.trustedKey] },
				redis: {
					publish: async () => {
						throw new Error("Connection is closed.");
					},
				},
			});

			await expect(unheard.install((await tick()).bytes)).resolves.toMatchObject({ outcome: "installed", announcement: "failed" });
			await expect(unheard.disable(PLUGIN_ID)).resolves.toEqual({ changed: true, announcement: "failed" });

			await expect(store.list()).resolves.toEqual([{ id: PLUGIN_ID, version: "1.0.0", enabled: false }]);
			await expect(unheard.remove(PLUGIN_ID)).resolves.toEqual({ changed: true, announcement: "failed" });
			await expect(store.list()).resolves.toEqual([]);
		});
	});

	describe("two installs at once", () => {
		const ROUNDS = 5;
		let second: Postgres;

		beforeAll(() => {
			second = createPostgres(database.url);
		});

		afterAll(async () => {
			await second?.close();
		});

		/** Installs both archives at once, over connections of their own. */
		function race(first: TestArchive, other: TestArchive) {
			const elsewhere = storeTrusting([publisher], second);
			return Promise.allSettled([store.install(first.bytes), elsewhere.install(other.bytes)]);
		}

		// Whichever is first, the version that reads the newer content ends up active: the
		// other is either replaced by it or refused, but only if the check and the write are one.
		it.each([
			["over an active version", true],
			["of a plugin that is new", false],
		])("never leave the version that reads only older content active, %s", async (_what, installedBefore) => {
			for (let round = 0; round < ROUNDS; round += 1) {
				await postgres.db.delete(plugins);
				if (installedBefore) {
					await store.install((await tick()).bytes);
				}
				const older = await tick({}, "1.1.0");
				const newer = await tick({ contentVersion: 2 }, "2.0.0");

				const newerFirst = round % 2 === 1;
				const results = await race(newerFirst ? newer : older, newerFirst ? older : newer);
				const [olderResult, newerResult] = newerFirst ? [results[1], results[0]] : results;

				expect(newerResult).toMatchObject({ status: "fulfilled" });
				if (olderResult.status === "rejected") {
					expect(olderResult.reason).toMatchObject({ name: "PluginInstallError", code: "older_content" });
				}
				const { plugins: pluginRows, versions } = await stored();
				expect(pluginRows).toHaveLength(1);
				expect(pluginRows[0].activeVersion).toBe("2.0.0");
				expect(versions.map(({ version }) => version)).toEqual([
					...(installedBefore ? ["1.0.0"] : []),
					...(olderResult.status === "fulfilled" ? ["1.1.0"] : []),
					"2.0.0",
				]);
			}
		});

		it("install the same files once", async () => {
			const archive = await tick();

			const results = await race(archive, archive);

			expect(results.map((result) => (result.status === "fulfilled" ? result.value.outcome : result.reason)).sort()).toEqual([
				"installed",
				"unchanged",
			]);
			expect((await stored()).versions).toHaveLength(1);
			expect(announced).toHaveLength(1);
		});

		it("keep one set of files for one version, and refuse the other", async () => {
			const results = await race(await tick(), await tick());

			expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
			const refused = results.find((result) => result.status === "rejected");
			expect(refused?.reason).toMatchObject({ name: "PluginInstallError", code: "different_files" });
			expect((await stored()).versions).toHaveLength(1);
		});
	});
});

/** The checker name of a bundled plugin, whichever it is. */
function bundledEnvName(): string {
	const envName = PLUGINS.map(({ checked }) => checked?.envName).find((name) => name !== undefined);
	if (envName === undefined) {
		throw new Error("no bundled plugin has a checker");
	}
	return envName;
}

describe("installed plugins without a database", () => {
	it("fails as unavailable, repeating nothing of the archive", async () => {
		const postgres = createPostgres(`postgres://engageed:a-password@127.0.0.1:${await closedPort()}/engageed`);
		try {
			const store = createInstalledPluginStore(postgres.db, {
				config: { ...loadConfig({}), pluginTrustedKeys: [publisher.trustedKey] },
				redis: { publish: async () => undefined },
			});
			const { bytes } = await tick();

			await expect(store.install(bytes)).rejects.toBeInstanceOf(DependencyUnavailableError);
			await expect(store.list()).rejects.toBeInstanceOf(DependencyUnavailableError);
		} finally {
			await postgres.close();
		}
	});

	it("refuses an archive nobody trusts before it needs the database", async () => {
		const postgres = createPostgres(`postgres://engageed:a-password@127.0.0.1:${await closedPort()}/engageed`);
		try {
			const store = createInstalledPluginStore(postgres.db, {
				config: { ...loadConfig({}), pluginTrustedKeys: [publisher.trustedKey] },
				redis: { publish: async () => undefined },
			});
			const files = (await tick()).files;

			await expect(store.install(await signedArchiveOf(files, stranger))).rejects.toMatchObject({ name: "PluginArchiveError" });
		} finally {
			await postgres.close();
		}
	});
});
