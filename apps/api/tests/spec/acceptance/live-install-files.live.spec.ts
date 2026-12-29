import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { Redis } from "ioredis";
import request, { type Response } from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { plugins, users } from "@engageed/db";
import type { ArchiveFiles } from "@engageed/plugin-archive";
import { INSTALLED_PLUGINS_HEADER, PLUGIN_FILES_PATH, PLUGINS_CHANGED_CHANNEL, pluginFilePath } from "@engageed/shared";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import { newCollection } from "../../support/classroom";
import type { SignedInInstructor } from "../../support/collections";
import { archiveOf, manifestOf, newPublisher, signedArchiveOf, trustedKeysText } from "../../support/plugin-archives";
import {
	type ApiProcess,
	pluginStore,
	PROMPTLY,
	signInDirectly,
	startApi,
	START_TIMEOUT_MS,
	untilListening,
	valkeyDatabase,
} from "../../support/processes";
import { valkeyDatabaseOf } from "../../support/valkey-databases";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../support/services";

// F15, slice host-modules: what a browser needs to run a plugin installed
// while EngageEd runs (ADR-016). `GET /api/plugins` lists the enabled
// installed plugins, the files of each version are served under
// PLUGIN_FILES_PATH at the path `pluginFilePath` gives, and every API
// response carries the digest of the list in INSTALLED_PLUGINS_HEADER. All of
// it is public, as students never sign in. Each replica is a process started
// from src/index.ts, so the test does not say how the app is put together.
//
// Only the files a browser loads are served: web.mjs, web.css and the chunks
// of the web code. The server code, the manifest and the signature are not.
// Every version stays served, enabled or not, until its plugin is removed, so
// a page opened before an upgrade or a disable still fetches what it knows.
//
// Creates and drops a throwaway database, and keeps to a logical database of
// Valkey of its own; skipped when either service does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const VALKEY_DATABASE = valkeyDatabaseOf(import.meta.filename);
const redisUrl = valkeyDatabase(resolveTestRedisUrl(), VALKEY_DATABASE);
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

const TICK = "org.example.tick";
const TOCK = "org.example.tock";
const publisher = newPublisher("example-2026", "org.example");

const YEAR_IN_SECONDS = 31_536_000;
const JAVASCRIPT_TYPES = ["text/javascript", "application/javascript"];

/** A chunk name of the kind a bundler gives, which the archive allows. */
const CHUNK = "chunk-Ab12_x.mjs";

describe.runIf(servicesRequired && !reachable)("plugin files and the installed list (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

type RawResponse = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

/** A GET of the path exactly as written, which supertest would tidy, dot segments and escapes included. */
function rawGet(url: string, path: string): Promise<RawResponse> {
	const { hostname, port } = new URL(url);
	return new Promise((settle, fail) => {
		const outgoing = httpRequest({ hostname, port, path, method: "GET" }, (incoming) => {
			let body = "";
			incoming.setEncoding("utf8");
			incoming.on("data", (text: string) => (body += text));
			incoming.on("end", () => settle({ status: incoming.statusCode ?? 0, headers: incoming.headers, body }));
		});
		outgoing.on("error", fail);
		outgoing.end();
	});
}

/** The media type of a response, without its parameters. */
function mediaType(headers: RawResponse["headers"]): string {
	return String(headers["content-type"] ?? "")
		.split(";")[0]
		.trim()
		.toLowerCase();
}

/** The directives of a response's Cache-Control, in lower case. */
function cacheDirectives(headers: RawResponse["headers"]): string[] {
	return String(headers["cache-control"] ?? "")
		.split(",")
		.map((directive) => directive.trim().toLowerCase())
		.filter((directive) => directive !== "");
}

/** The text of an archive's file. */
function textOf(files: ArchiveFiles, name: string): string {
	return new TextDecoder().decode(files.get(name));
}

type Installable = { files: ArchiveFiles; bytes: Uint8Array };

/**
 * A plugin whose browser code imports a chunk of its own, with a stylesheet
 * when asked. The label is in the chunk and the stylesheet, so two archives of
 * the same version can hold other files.
 */
async function browserPlugin(id: string, version: string, { stylesheet = true, label = randomUUID() } = {}): Promise<Installable> {
	const web = `import { h } from "vue";\nimport { label } from "./${CHUNK}";\nexport default { render: () => h("p", label) };\n`;
	const { files } = await archiveOf({ manifest: manifestOf(id, version), web, label }, publisher);
	const text = new TextEncoder();
	const all = new Map(files);
	all.set(CHUNK, text.encode(`export const label = ${JSON.stringify(label)};\n`));
	if (stylesheet) {
		all.set("web.css", text.encode(`.tick-${label} { color: rebeccapurple; }\n`));
	}
	return { files: all, bytes: await signedArchiveOf(all, publisher) };
}

describe.skipIf(!reachable)("plugin files and the installed list", { timeout: 120_000 }, () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let redis: Redis;
	let first: ApiProcess;
	let second: ApiProcess;
	let ada: SignedInInstructor;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = new Redis(redisUrl);
		const env = { DATABASE_URL: database.url, REDIS_URL: redisUrl, PLUGIN_TRUSTED_KEYS: trustedKeysText([publisher]) };
		[first, second] = await Promise.all([startApi(env), startApi(env)]);
		await Promise.all([untilListening(first), untilListening(second)]);
	}, 2 * START_TIMEOUT_MS);

	afterAll(async () => {
		await Promise.all([first?.kill(), second?.kill()]);
		await redis?.flushdb();
		redis?.disconnect();
		await postgres?.close();
		await database?.drop();
	});

	beforeEach(async () => {
		await postgres.db.delete(users);
		await postgres.db.delete(plugins);
		await redis.publish(PLUGINS_CHANGED_CHANNEL, "{}");
		ada = await signInDirectly(postgres, redis, "Ada");
		// Each replica lists nothing again, and says so in its responses, before the test starts.
		for (const { url } of [first, second]) {
			await expect.poll(async () => listing(await listPlugins(url)), { ...PROMPTLY, message: url }).toBe("200 []");
			await untilHeaderIsListed(url);
		}
	}, 60_000);

	/** A list's status and plugins, to wait on. */
	function listing(res: Response): string {
		return `${res.status} ${JSON.stringify(res.body.plugins ?? res.body)}`;
	}

	function listPlugins(url: string): request.Test {
		return request(url).get("/api/plugins");
	}

	/** The ids and versions listed, in id order. */
	async function listed(url: string): Promise<{ id: string; version: string }[]> {
		const res = await listPlugins(url);
		return [...(res.body.plugins ?? [])]
			.map(({ id, version }: { id: string; version: string }) => ({ id, version }))
			.sort((some, other) => some.id.localeCompare(other.id));
	}

	/** The listed plugin of this id, once the replica lists it at this version. */
	async function listedOnce(url: string, id: string, version: string) {
		await expect.poll(async () => (await listed(url)).find((plugin) => plugin.id === id)?.version, { ...PROMPTLY, message: url }).toBe(version);
		const res = await listPlugins(url);
		return res.body.plugins.find((plugin: { id: string }) => plugin.id === id);
	}

	/** The digest the header of a response carries, or undefined. */
	function headerDigest(res: Response): unknown {
		return res.headers[INSTALLED_PLUGINS_HEADER.toLowerCase()];
	}

	/** Waits until the replica's responses carry the digest its list gives. */
	async function untilHeaderIsListed(url: string): Promise<void> {
		await expect
			.poll(
				async () => {
					const digest = (await listPlugins(url)).body.digest;
					return digest !== undefined && headerDigest(await request(url).get("/api/auth/me")) === digest;
				},
				{ ...PROMPTLY, message: `${url} carries the listed digest` },
			)
			.toBe(true);
	}

	/** The folder a listed plugin's files are in, from the contract's path of one of them. */
	function folderOf(plugin: object): string {
		return pluginFilePath(plugin as Parameters<typeof pluginFilePath>[0], "web.mjs").slice(0, -"web.mjs".length);
	}

	/** What the app answers for a path that is nothing at all, which every refused file must match. */
	async function nothingAt(url: string): Promise<RawResponse> {
		return rawGet(url, `/nothing-here-${randomUUID()}`);
	}

	async function expectNotFound(url: string, path: string): Promise<void> {
		const nothing = await nothingAt(url);
		const res = await rawGet(url, path);
		expect(res.status, path).toBe(404);
		expect(res.body, path).toBe(nothing.body);
		expect(mediaType(res.headers), path).toBe(mediaType(nothing.headers));
		expect(cacheDirectives(res.headers), path).not.toContain("immutable");
	}

	async function expectServed(url: string, path: string, contents: string, types: readonly string[]): Promise<void> {
		const res = await rawGet(url, path);
		expect(res.status, `${path}: ${res.body}`).toBe(200);
		expect(types, path).toContain(mediaType(res.headers));
		expect(res.body, path).toBe(contents);
		const directives = cacheDirectives(res.headers);
		expect(directives, path).toEqual(expect.arrayContaining(["public", `max-age=${YEAR_IN_SECONDS}`, "immutable"]));
	}

	describe("GET /api/plugins", () => {
		it("lists nothing, with a digest, while nothing is installed, to anyone", async () => {
			const res = await listPlugins(first.url);

			expect(res.status, res.text).toBe(200);
			expect(res.body.plugins).toEqual([]);
			expect(typeof res.body.digest).toBe("string");
			expect(res.body.digest.length).toBeGreaterThan(0);
		});

		it("lists each enabled installed plugin by id and version, whether it has a stylesheet, and its hash, without a sign-in", async () => {
			const store = pluginStore(postgres, publisher, redis);
			await store.install((await browserPlugin(TICK, "1.2.0")).bytes);
			await store.install((await browserPlugin(TOCK, "2.0.0+build.5", { stylesheet: false })).bytes);

			for (const { url } of [first, second]) {
				await expect.poll(() => listed(url), { ...PROMPTLY, message: url }).toEqual([
					{ id: TICK, version: "1.2.0" },
					{ id: TOCK, version: "2.0.0+build.5" },
				]);
				const res = await listPlugins(url);
				expect(res.status).toBe(200);
				const byId = new Map(res.body.plugins.map((plugin: { id: string }) => [plugin.id, plugin]));
				expect(byId.get(TICK)).toMatchObject({ stylesheet: true, hash: expect.any(String) });
				expect(byId.get(TOCK)).toMatchObject({ stylesheet: false, hash: expect.any(String) });
			}
		});

		it("leaves out a disabled plugin, and lists it again once it is enabled", async () => {
			const store = pluginStore(postgres, publisher, redis);
			await store.install((await browserPlugin(TICK, "1.0.0")).bytes);
			await store.install((await browserPlugin(TOCK, "1.0.0")).bytes);
			await expect.poll(async () => (await listed(first.url)).length, PROMPTLY).toBe(2);

			await store.disable(TICK);
			await expect.poll(() => listed(first.url), PROMPTLY).toEqual([{ id: TOCK, version: "1.0.0" }]);

			await store.enable(TICK);
			await expect.poll(async () => (await listed(first.url)).length, PROMPTLY).toBe(2);
		});

		it("is answered by the route, not the guard, and only by that exact path", async () => {
			const res = await listPlugins(first.url).set("Cookie", "engageed_session=garbage");
			expect(res.status, res.text).toBe(200);
			for (const path of ["/api/plugins/", "/API/PLUGINS", "/api/Plugins"]) {
				expect((await request(first.url).get(path)).status, path).toBe(401);
			}
			expect((await request(first.url).post("/api/plugins").send({})).status).toBe(401);
		});
	});

	describe(`the ${INSTALLED_PLUGINS_HEADER} header`, () => {
		/** The header of a response, which must be there. */
		function digestOf(res: Response): string {
			const digest = headerDigest(res);
			expect(digest, `${res.status} ${res.text}`).toEqual(expect.any(String));
			return String(digest);
		}

		async function listedDigest(url: string): Promise<string> {
			return (await listPlugins(url)).body.digest;
		}

		it("is on every API response, whatever its status and whoever asks, and is the list's digest", async () => {
			const collectionId = await newCollection(first.url, ada);
			const digest = await listedDigest(first.url);
			const responses = [
				await listPlugins(first.url),
				await request(first.url).get("/api/auth/me"),
				await request(first.url).get("/api/auth/me").set("Cookie", ada.cookie),
				await request(first.url).get("/api/nothing"),
				await request(first.url).get("/api/collections").set("Cookie", ada.cookie),
				await request(first.url).get(`/api/collections/${collectionId}`).set("Cookie", ada.cookie),
				await request(first.url).get(`/api/collections/${randomUUID()}`).set("Cookie", ada.cookie),
				await request(first.url).post("/api/collections").set("Cookie", ada.cookie).send({}),
				await request(first.url).post("/api/collections").set("Cookie", ada.cookie).type("form").send({ title: "x" }),
				await request(first.url).get("/api/participants/me"),
				await request(first.url).post("/api/participants").send({ joinCode: "NOPE", displayName: "Sam" }),
			];

			expect(new Set(responses.map((res) => res.status)).size).toBeGreaterThan(3);
			for (const [index, res] of responses.entries()) {
				expect(digestOf(res), `response ${index}`).toBe(digest);
			}
		});

		it("is the same on every replica for the same plugins", async () => {
			expect(digestOf(await request(second.url).get("/api/auth/me"))).toBe(digestOf(await request(first.url).get("/api/auth/me")));

			await pluginStore(postgres, publisher, redis).install((await browserPlugin(TICK, "1.0.0")).bytes);
			await listedOnce(first.url, TICK, "1.0.0");
			await listedOnce(second.url, TICK, "1.0.0");
			await untilHeaderIsListed(first.url);
			await untilHeaderIsListed(second.url);

			expect(await listedDigest(second.url)).toBe(await listedDigest(first.url));
			expect(digestOf(await request(second.url).get("/api/auth/me"))).toBe(digestOf(await request(first.url).get("/api/auth/me")));
		});

		it("changes when a plugin is installed, upgraded or disabled, and is as before once the same plugins are back", async () => {
			const store = pluginStore(postgres, publisher, redis);
			const empty = digestOf(await request(first.url).get("/api/auth/me"));

			await store.install((await browserPlugin(TICK, "1.0.0")).bytes);
			await listedOnce(first.url, TICK, "1.0.0");
			await untilHeaderIsListed(first.url);
			const installed = digestOf(await request(first.url).get("/api/auth/me"));
			expect(installed).not.toBe(empty);
			expect(await listedDigest(first.url)).toBe(installed);

			await store.install((await browserPlugin(TICK, "1.1.0")).bytes);
			await listedOnce(first.url, TICK, "1.1.0");
			await untilHeaderIsListed(first.url);
			const upgraded = digestOf(await request(first.url).get("/api/auth/me"));
			expect([empty, installed]).not.toContain(upgraded);
			expect(await listedDigest(first.url)).toBe(upgraded);

			await store.disable(TICK);
			await expect.poll(() => listed(first.url), PROMPTLY).toEqual([]);
			await untilHeaderIsListed(first.url);
			const disabled = digestOf(await request(first.url).get("/api/auth/me"));
			expect(disabled).not.toBe(upgraded);
			expect(disabled).toBe(empty);

			await store.enable(TICK);
			await listedOnce(first.url, TICK, "1.1.0");
			await untilHeaderIsListed(first.url);
			expect(digestOf(await request(first.url).get("/api/auth/me"))).toBe(upgraded);
		});

		it("changes when a removed plugin comes back under the same version with other files", async () => {
			const store = pluginStore(postgres, publisher, redis);
			await store.install((await browserPlugin(TICK, "1.0.0")).bytes);
			const before = await listedOnce(first.url, TICK, "1.0.0");
			const digestBefore = await listedDigest(first.url);

			await store.disable(TICK);
			await store.remove(TICK);
			await store.install((await browserPlugin(TICK, "1.0.0")).bytes);

			await expect.poll(() => listedDigest(first.url), PROMPTLY).not.toBe(digestBefore);
			const after = await listedOnce(first.url, TICK, "1.0.0");
			expect(after.hash).not.toBe(before.hash);
			await untilHeaderIsListed(first.url);
		});
	});

	describe(`GET ${PLUGIN_FILES_PATH}/...`, () => {
		it("serves each file the browser loads, as it was signed, with its type, cached for a year, without a sign-in", async () => {
			const store = pluginStore(postgres, publisher, redis);
			const tick = await browserPlugin(TICK, "1.2.0");
			const tock = await browserPlugin(TOCK, "2.0.0+build.5", { stylesheet: false });
			await store.install(tick.bytes);
			await store.install(tock.bytes);

			for (const { url } of [first, second]) {
				const listedTick = await listedOnce(url, TICK, "1.2.0");
				const listedTock = await listedOnce(url, TOCK, "2.0.0+build.5");
				await expectServed(url, pluginFilePath(listedTick, "web.mjs"), textOf(tick.files, "web.mjs"), JAVASCRIPT_TYPES);
				await expectServed(url, pluginFilePath(listedTick, CHUNK), textOf(tick.files, CHUNK), JAVASCRIPT_TYPES);
				await expectServed(url, pluginFilePath(listedTick, "web.css"), textOf(tick.files, "web.css"), ["text/css"]);
				await expectServed(url, pluginFilePath(listedTock, "web.mjs"), textOf(tock.files, "web.mjs"), JAVASCRIPT_TYPES);
				await expectNotFound(url, pluginFilePath(listedTock, "web.css"));
			}
		});

		it("never serves the server code, the manifest or the signature, nor a file the version does not hold", async () => {
			const archive = await browserPlugin(TICK, "1.0.0");
			await pluginStore(postgres, publisher, redis).install(archive.bytes);
			const tick = await listedOnce(first.url, TICK, "1.0.0");
			const folder = folderOf(tick);
			await expectServed(first.url, `${folder}web.mjs`, textOf(archive.files, "web.mjs"), JAVASCRIPT_TYPES);

			for (const file of ["server.mjs", "manifest.json", "SIGNATURE", "nothing.mjs", "WEB.MJS", "web.MJS", "web.js", "index.html", ""]) {
				await expectNotFound(first.url, `${folder}${file}`);
			}
		});

		it("refuses tricks with the path with the 404 of a path that is nothing", async () => {
			await pluginStore(postgres, publisher, redis).install((await browserPlugin(TICK, "1.0.0")).bytes);
			const tick = await listedOnce(first.url, TICK, "1.0.0");
			const folder = folderOf(tick);

			for (const file of [
				"..%2Fserver.mjs",
				"%2e%2e%2fserver.mjs",
				"..%5Cserver.mjs",
				"./web.mjs",
				"../web.mjs",
				"%2E%2Fweb.mjs",
				"web.mjs%00",
				"web.mjs%00.css",
				"web.mjs/",
				"web.mjs/x",
				"web.mjs%2F",
				"server.mjs%3F.mjs",
				"%20web.mjs",
				"web%2Emjs%2F..%2Fserver.mjs",
			]) {
				await expectNotFound(first.url, `${folder}${file}`);
			}
			const segments = folder.split("/");
			const [, , id, version, hash] = segments;
			expect(segments).toEqual(["", PLUGIN_FILES_PATH.slice(1), id, version, hash, ""]);
			const paths = [
				`${PLUGIN_FILES_PATH}/${id}/${version}/web.mjs`,
				`${PLUGIN_FILES_PATH}/${id}/${version}/${hash}/${hash}/web.mjs`,
				`${PLUGIN_FILES_PATH}/${id}/${version}/..%2F${version}/${hash}/web.mjs`,
				`${PLUGIN_FILES_PATH}/${id}%2F${version}/${hash}/web.mjs`,
				`${PLUGIN_FILES_PATH}/${id.toUpperCase()}/${version}/${hash}/web.mjs`,
				`${PLUGIN_FILES_PATH}/${id}/${version}/${hash.toUpperCase()}/web.mjs`,
				`${PLUGIN_FILES_PATH}/${id}/${version}/${hash}x/web.mjs`,
				`${PLUGIN_FILES_PATH}/${id}/${version}/${hash.slice(0, -1)}/web.mjs`,
				`${PLUGIN_FILES_PATH}/${id}/v${version}/${hash}/web.mjs`,
				`${PLUGIN_FILES_PATH}/${id}/${version}/${hash}`,
				`${PLUGIN_FILES_PATH}/${id}/${version}`,
				`${PLUGIN_FILES_PATH}/${id}`,
				PLUGIN_FILES_PATH,
				`${PLUGIN_FILES_PATH}/`,
			];
			// A hash of digits alone has no upper case, and would name the file served.
			for (const path of paths.filter((path) => path !== pluginFilePath(tick, "web.mjs"))) {
				await expectNotFound(first.url, path);
			}
		});

		it("refuses an id, version or hash that is not installed, with the 404 of a path that is nothing", async () => {
			const store = pluginStore(postgres, publisher, redis);
			await store.install((await browserPlugin(TICK, "1.0.0")).bytes);
			await store.install((await browserPlugin(TOCK, "1.0.0")).bytes);
			const tick = await listedOnce(first.url, TICK, "1.0.0");
			const tock = await listedOnce(first.url, TOCK, "1.0.0");
			expect(tick.hash).not.toBe(tock.hash);

			for (const plugin of [
				{ ...tick, id: "org.example.nothing" },
				{ ...tick, version: "1.0.1" },
				{ ...tick, hash: tock.hash },
				{ ...tock, hash: tick.hash },
				{ ...tick, id: TOCK },
				{ ...tick, hash: "0".repeat(String(tick.hash).length) },
				{ ...tick, hash: "" },
			]) {
				await expectNotFound(first.url, pluginFilePath(plugin, "web.mjs"));
			}
		});

		it("keeps serving an earlier version's files after an upgrade, and a disabled plugin's, so an open page still finds them", async () => {
			const store = pluginStore(postgres, publisher, redis);
			const older = await browserPlugin(TICK, "1.0.0");
			const newer = await browserPlugin(TICK, "1.1.0");
			await store.install(older.bytes);
			const olderListed = await listedOnce(first.url, TICK, "1.0.0");

			await store.install(newer.bytes);
			const newerListed = await listedOnce(first.url, TICK, "1.1.0");

			await expectServed(first.url, pluginFilePath(olderListed, CHUNK), textOf(older.files, CHUNK), JAVASCRIPT_TYPES);
			await expectServed(first.url, pluginFilePath(newerListed, CHUNK), textOf(newer.files, CHUNK), JAVASCRIPT_TYPES);
			await expectNotFound(first.url, pluginFilePath({ ...olderListed, hash: newerListed.hash }, CHUNK));

			await store.disable(TICK);
			await expect.poll(() => listed(first.url), PROMPTLY).toEqual([]);
			await expectServed(first.url, pluginFilePath(newerListed, "web.mjs"), textOf(newer.files, "web.mjs"), JAVASCRIPT_TYPES);
			await expectServed(first.url, pluginFilePath(olderListed, "web.css"), textOf(older.files, "web.css"), ["text/css"]);
		});

		it("stops serving a removed plugin's files, and serves only the new files of one that comes back under the same version", async () => {
			const store = pluginStore(postgres, publisher, redis);
			const before = await browserPlugin(TICK, "1.0.0");
			const after = await browserPlugin(TICK, "1.0.0");
			await store.install(before.bytes);
			const beforeListed = await listedOnce(first.url, TICK, "1.0.0");

			await store.disable(TICK);
			await store.remove(TICK);
			await expectNotFound(first.url, pluginFilePath(beforeListed, "web.mjs"));

			await store.install(after.bytes);
			await expect.poll(async () => (await listedOnce(first.url, TICK, "1.0.0")).hash, PROMPTLY).not.toBe(beforeListed.hash);
			const afterListed = await listedOnce(first.url, TICK, "1.0.0");

			await expectServed(first.url, pluginFilePath(afterListed, CHUNK), textOf(after.files, CHUNK), JAVASCRIPT_TYPES);
			await expectNotFound(first.url, pluginFilePath(beforeListed, CHUNK));
		});
	});
});
