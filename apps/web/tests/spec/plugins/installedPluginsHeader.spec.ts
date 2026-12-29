import type { InstalledPlugin } from "@engageed/shared";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "vue";
import { registerPlugins } from "../../../src/plugins";
import { questionType } from "../../../src/question-types";
import {
	headersWith,
	heldReply,
	installedPlugin,
	loadEveryStylesheet,
	PLUGINS_LIST_URL,
	pluginsListResponse,
	refreshInstalledPlugins,
	responseOf,
	servePlugin,
} from "../../installedPlugins";
import { type MockedAxios, settle } from "../../questions";
import { httpError, networkError } from "../../utils";

// F15, slice web (ADR-016): every API response carries the installed
// plugins' digest in INSTALLED_PLUGINS_HEADER. Registering the app's plugins
// installs an axios response interceptor that, when a response's digest
// differs from the one the page holds, reads `GET /api/plugins` again and
// loads what is new before it hands the response on, so a page has a new
// type's code before it shows a question of that type. The router and
// Vuetify are replaced by plugins that do nothing, so registering the app's
// plugins installs only what this spec is about.

vi.mock("../../../src/router", () => ({ default: { install: () => undefined } }));
vi.mock("../../../src/plugins/vuetify", () => ({ default: { install: () => undefined } }));

vi.mock("/plugins/org.example.first/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.first"));
vi.mock("/plugins/org.example.second/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.second"));
vi.mock("/plugins/org.example.third/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.third"));
vi.mock("/plugins/org.example.fourth/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.fourth"));
vi.mock("/plugins/org.example.fifth/1.0.0/h1/web.mjs", async () => (await import("../../installedPlugins")).servePluginModule("org.example.fifth"));

const mockedAxios = axios as unknown as MockedAxios;

type Fulfilled = (response: unknown) => unknown;
type Rejected = (error: unknown) => unknown;

/** What `GET /api/plugins` answers next. */
let listReply: () => Promise<unknown>;

function listing(digest: string, plugins: InstalledPlugin[]): () => Promise<unknown> {
	return () => pluginsListResponse({ digest, plugins });
}

/** How many times the page has read the installed list. */
const listReads = () => mockedAxios.get.mock.calls.filter(([url]) => url === PLUGINS_LIST_URL).length;

/** The response interceptor that registering the app's plugins installs on the shared axios instance. */
function installedInterceptor(): { fulfilled: Fulfilled, rejected: Rejected | undefined } {
	registerPlugins(createApp({ render: () => null }));
	const installed = vi.mocked(axios.interceptors.response.use).mock.calls.filter(([fulfilled]) => typeof fulfilled === "function");
	expect(installed, "registerPlugins installs one response interceptor that sees successful responses").toHaveLength(1);
	const [fulfilled, rejected] = installed[0] ?? [];
	return { fulfilled: (fulfilled ?? ((response: unknown) => response)) as Fulfilled, rejected: rejected as Rejected | undefined };
}

/** Whether the promise has settled once everything already queued has run. */
async function hasSettled(promise: Promise<unknown>): Promise<boolean> {
	let settled = false;
	promise.then(
		() => (settled = true),
		() => (settled = true),
	);
	await settle();
	return settled;
}

/** A response to one of the instructor's calls, carrying `digest`. */
const collectionsResponse = (digest: string | undefined) => responseOf("/api/collections", { collections: [] }, digest);

let stopLoadingStylesheets: (() => void) | undefined;

beforeEach(async () => {
	stopLoadingStylesheets = loadEveryStylesheet();
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === PLUGINS_LIST_URL) {
			return listReply();
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	// Every test starts holding the digest "base", with nothing installed.
	listReply = listing("base", []);
	await refreshInstalledPlugins();
	mockedAxios.get.mockClear();
});

afterEach(() => {
	stopLoadingStylesheets?.();
	stopLoadingStylesheets = undefined;
});

describe("the installed plugins' digest on API responses", () => {
	test("hands on a response that carries the digest the page holds, without reading the list", async () => {
		const { fulfilled } = installedInterceptor();
		const response = await collectionsResponse("base");

		await expect(Promise.resolve(fulfilled(response))).resolves.toBe(response);
		expect(listReads()).toBe(0);
	});

	test("hands on a response with no digest as it is", async () => {
		const { fulfilled } = installedInterceptor();
		const response = await collectionsResponse(undefined);

		await expect(Promise.resolve(fulfilled(response))).resolves.toBe(response);
		expect(listReads()).toBe(0);
	});

	test("reads the list when the digest differs, and hands the response on only once the new type is registered", async () => {
		const { fulfilled } = installedInterceptor();
		servePlugin("org.example.first", { label: "First" });
		const list = heldReply<unknown>();
		listReply = () => list.promise;

		const response = await collectionsResponse("with-first");
		const handing = Promise.resolve(fulfilled(response)).then((handed) => ({ handed, registered: questionType("org.example.first") !== undefined }));

		expect(await hasSettled(handing), "the response waits for the list").toBe(false);
		expect(listReads()).toBe(1);
		list.resolve(await pluginsListResponse({ digest: "with-first", plugins: [installedPlugin("org.example.first")] }));

		await expect(handing).resolves.toEqual({ handed: response, registered: true });
	});

	test("responses that arrive together with a new digest share one read of the list", async () => {
		const { fulfilled } = installedInterceptor();
		servePlugin("org.example.second", { label: "Second" });
		const list = heldReply<unknown>();
		listReply = () => list.promise;

		const first = await collectionsResponse("with-second");
		const second = await responseOf("/api/auth/me", { user: null }, "with-second");
		const handing = Promise.all([fulfilled(first), fulfilled(second)]);
		await settle();
		list.resolve(await pluginsListResponse({ digest: "with-second", plugins: [installedPlugin("org.example.second")] }));

		await expect(handing).resolves.toEqual([first, second]);
		expect(listReads()).toBe(1);
		expect(questionType("org.example.second")?.web.label).toBe("Second");
	});

	test("still hands the response on when the list cannot be read", async () => {
		const { fulfilled } = installedInterceptor();
		listReply = async () => {
			throw networkError(PLUGINS_LIST_URL);
		};
		const response = await collectionsResponse("unreadable");

		await expect(Promise.resolve(fulfilled(response))).resolves.toBe(response);
	});

	test("an error response with a new digest also brings the new type before it is passed on, still as the same error", async () => {
		const { rejected } = installedInterceptor();
		expect(rejected, "the interceptor sees failed responses too").toBeTypeOf("function");
		servePlugin("org.example.third", { label: "Third" });
		listReply = listing("with-third", [installedPlugin("org.example.third")]);
		const error = httpError(409, { error: "This question's type isn't installed." }, "/api/sessions/1/open");
		Object.assign(error.response, { headers: await headersWith("with-third") });

		const passing = Promise.resolve(rejected?.(error)).then(
			() => ({ rejectedWith: undefined, registered: questionType("org.example.third") !== undefined }),
			(reason: unknown) => ({ rejectedWith: reason, registered: questionType("org.example.third") !== undefined }),
		);

		await expect(passing).resolves.toEqual({ rejectedWith: error, registered: true });
	});

	test("the list's own response, which carries the new digest too, does not start another read", async () => {
		const { fulfilled } = installedInterceptor();
		servePlugin("org.example.fourth", { label: "Fourth" });
		listReply = listing("with-fourth", [installedPlugin("org.example.fourth")]);
		// As axios does: every response, the list's included, goes through the interceptor.
		mockedAxios.get.mockImplementation(async (url: string) => {
			if (url === PLUGINS_LIST_URL) {
				return fulfilled(await listReply());
			}
			throw httpError(404, { error: "Not found." }, url);
		});
		const response = await collectionsResponse("with-fourth");

		const handing = Promise.resolve(fulfilled(response));

		expect(await hasSettled(handing), "the response is handed on, not left waiting for itself").toBe(true);
		await expect(handing).resolves.toBe(response);
		expect(listReads()).toBe(1);
		expect(questionType("org.example.fourth")?.web.label).toBe("Fourth");
	});

	test("a response that arrives while the list is being read waits for that read, and starts no other when the digests match", async () => {
		const { fulfilled } = installedInterceptor();
		servePlugin("org.example.fifth", { label: "Fifth" });
		const list = heldReply<unknown>();
		listReply = () => list.promise;
		const reading = refreshInstalledPlugins();
		await settle();

		const response = await collectionsResponse("with-fifth");
		const handing = Promise.resolve(fulfilled(response)).then((handed) => ({ handed, registered: questionType("org.example.fifth") !== undefined }));
		expect(await hasSettled(handing), "the response waits for the read under way").toBe(false);

		list.resolve(await pluginsListResponse({ digest: "with-fifth", plugins: [installedPlugin("org.example.fifth")] }));
		await reading;

		await expect(handing).resolves.toEqual({ handed: response, registered: true });
		expect(listReads()).toBe(1);
	});
});
