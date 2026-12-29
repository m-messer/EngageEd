import { AsyncResource } from "node:async_hooks";
import { once } from "node:events";
import { Agent, createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Router, type Express } from "express";
import request from "supertest";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SHORT_TYPE } from "@engageed/plugin-sdk/testing";
import {
	hostOver,
	idsIn,
	InstalledPlugins,
	pluginArchive,
	settle,
	type TestArchive,
	type TestHost,
	TICK,
	TOCK,
} from "../../../../packages/plugin-host/tests/support/plugins";
import { createMemorySessionStore, createTestApp, signIn } from "../support/auth";

// F15, slice servers, criterion S2 (ADR-016): createApp runs every request on
// the plugins that are newest when it starts, until its response closes. The
// host is real, over installed plugins kept in memory, and the requests go
// over real connections, since what a request's body and its closing do to the
// snapshot is Node's doing.

const BEFORE = [SHORT_TYPE, TICK];
const AFTER = [SHORT_TYPE, TICK, TOCK];

/** Something a test waits for, and lets happen. */
function gate(): { opened: Promise<void>; open: () => void } {
	let open = (): void => undefined;
	const opened = new Promise<void>((settled) => {
		open = settled;
	});
	return { opened, open };
}

describe("a request and the plugins", () => {
	let tick: TestArchive;
	let tock: TestArchive;
	let installed: InstalledPlugins;
	let host: TestHost["host"];
	let app: Express;
	let server: Server;
	let cookie: string;
	/** Reached when a handler that waits has started. */
	let waiting: ReturnType<typeof gate>;
	/** Lets it go on. */
	let release: ReturnType<typeof gate>;
	/** What a handler saw after it swapped the plugins itself. */
	let seenAfterSwapping: string[];
	/** Asks for the plugins from what that handler left behind, as a connection it opened would. */
	let leftBehind: () => string[];
	/** Runs while the guard reads the session, once it is set. */
	let whileSigningIn: (() => Promise<void>) | undefined;

	beforeAll(async () => {
		tick = await pluginArchive(TICK);
		tock = await pluginArchive(TOCK);
	});

	/** Commits the second plugin and swaps it in. */
	async function swap(): Promise<void> {
		installed.set(tick, tock);
		await host.refresh();
	}

	/** Leaves something behind, swaps the plugins and notes which the request then has. */
	async function swapWithin(): Promise<void> {
		leftBehind = AsyncResource.bind(() => idsIn(host));
		await swap();
		seenAfterSwapping = idsIn(host);
	}

	function pluginsRouter(): Router {
		const router = Router();
		router.get("/", (_req, res) => {
			res.json(idsIn(host));
		});
		router.post("/", (_req, res) => {
			res.json(idsIn(host));
		});
		router.get("/waiting", async (_req, res) => {
			const atTheStart = idsIn(host);
			waiting.open();
			await release.opened;
			await settle();
			res.json([atTheStart, idsIn(host)]);
		});
		router.get("/swapping", async (_req, res) => {
			await swapWithin();
			res.json("done");
		});
		router.get("/failing", async () => {
			await swapWithin();
			throw new Error("The handler failed.");
		});
		router.get("/unanswered", async () => {
			await swapWithin();
			waiting.open();
		});
		return router;
	}

	beforeEach(async () => {
		installed = new InstalledPlugins([tick]);
		({ host } = hostOver(installed));
		await host.refresh();
		waiting = gate();
		release = gate();
		whileSigningIn = undefined;
		const memory = createMemorySessionStore();
		const built = createTestApp({
			pluginHost: host,
			sessions: {
				...memory,
				touch: async (id) => {
					await whileSigningIn?.();
					return memory.touch(id);
				},
			},
			routers: [{ path: "/api/plugins-seen", router: pluginsRouter() }],
		});
		app = built.app;
		({ cookie } = await signIn(app, built.oidc));
		server = createServer(app);
		await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
	});

	afterEach(async () => {
		release.open();
		server.closeAllConnections();
		await new Promise((closed) => server.close(closed));
	});

	const seenBy = (path: string) => request(server).get(`/api/plugins-seen${path}`).set("Cookie", cookie);

	/** Sends the head of a POST, and none of its body. */
	function startPost(bytes: number): ClientRequest {
		const { port } = server.address() as AddressInfo;
		const sent = httpRequest({
			host: "127.0.0.1",
			port,
			method: "POST",
			path: "/api/plugins-seen",
			headers: { Cookie: cookie, "Content-Type": "application/json", "Content-Length": bytes },
		});
		sent.flushHeaders();
		return sent;
	}

	async function jsonOf(response: IncomingMessage): Promise<unknown> {
		const chunks: Uint8Array[] = [];
		for await (const chunk of response) {
			chunks.push(chunk as Uint8Array);
		}
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	}

	it("ends on the plugins it started with, while one that starts after the swap has the new ones", async () => {
		// supertest sends a request only once something waits for it.
		const early = seenBy("/waiting").then((res) => res);
		await waiting.opened;

		await swap();
		expect(idsIn(host)).toEqual(AFTER);
		const late = await seenBy("/");
		release.open();

		expect(late.body).toEqual(AFTER);
		expect((await early).body).toEqual([BEFORE, BEFORE]);
	});

	it("ends on the plugins it started with when its body arrives after the swap", async () => {
		const body = JSON.stringify({ any: "thing" });
		const received = once(server, "request");
		const early = startPost(body.length);
		const answered = once(early, "response") as Promise<[IncomingMessage]>;
		await received;
		await settle();

		await swap();
		early.end(body);

		const [response] = await answered;
		expect(response.statusCode).toBe(200);
		expect(await jsonOf(response)).toEqual(BEFORE);
	});

	it("ends on the plugins it started with when they are swapped while it is signed in", async () => {
		whileSigningIn = async () => {
			whileSigningIn = undefined;
			await swap();
		};

		expect((await seenBy("/")).body).toEqual(BEFORE);
	});

	it.each([
		["has been sent", "/swapping", 200],
		["is a failure", "/failing", 500],
	])("lets go of its plugins once its response %s, so what it left behind sees the newest", async (_what, path, status) => {
		expect((await seenBy(path)).status).toBe(status);

		expect(seenAfterSwapping).toEqual(BEFORE);
		await expect.poll(() => leftBehind()).toEqual(AFTER);
	});

	it("lets go of its plugins when its client goes away before it is answered", async () => {
		const { port } = server.address() as AddressInfo;
		const abandoned = httpRequest({ host: "127.0.0.1", port, path: "/api/plugins-seen/unanswered", headers: { Cookie: cookie } });
		abandoned.on("error", () => undefined);
		abandoned.end();
		await waiting.opened;
		expect(seenAfterSwapping).toEqual(BEFORE);
		expect(leftBehind()).toEqual(BEFORE);

		abandoned.destroy();

		await expect.poll(() => leftBehind()).toEqual(AFTER);
	});

	it("starts each request on a connection that is kept open afresh", async () => {
		const agent = new Agent({ keepAlive: true, maxSockets: 1 });
		const { port } = server.address() as AddressInfo;
		const ask = async (): Promise<unknown> => {
			const sent = httpRequest({ host: "127.0.0.1", port, path: "/api/plugins-seen", headers: { Cookie: cookie }, agent });
			sent.end();
			const [response] = (await once(sent, "response")) as [IncomingMessage];
			return jsonOf(response);
		};
		try {
			expect(await ask()).toEqual(BEFORE);
			await swap();
			expect(await ask()).toEqual(AFTER);
		} finally {
			agent.destroy();
		}
	});
});
