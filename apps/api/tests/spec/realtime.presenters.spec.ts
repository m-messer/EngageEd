import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { SHORT_TYPE } from "@engageed/plugin-sdk/testing";
import {
	PRESENTER_SOCKET_ERRORS,
	type PresenterScreen,
	presenterWatchAckSchema,
	SESSION_SOCKET_ERRORS,
	type SessionState,
} from "@engageed/shared";
import { createRealtime, TOKEN_WATCH_BURST } from "../../src/realtime";
import { SECURE_PRESENTER_COOKIE_NAME } from "../../src/routes/presenters";
import { DependencyUnavailableError } from "../../src/services/errors";
import type { PresenterScreenScope, PresenterScreenService } from "../../src/services/presenter-screen";
import { signPresenterToken } from "../../src/services/presenter-tokens";
import { createTestApp, TEST_COOKIE } from "../support/auth";
import { client, connectResult, listen, quietPeriod, type Replica, type SessionSocket, watcher, type Watcher } from "../support/live-sessions";
import { PRESENTER_COOKIE_NAME } from "../support/presenters";
import { TEST_PARTICIPANT_TOKEN } from "../support/participants";
import {
	hostOver,
	idsIn,
	InstalledPlugins,
	pluginArchive,
	type TestArchive,
	TICK,
	TOCK,
} from "../../../../packages/plugin-host/tests/support/plugins";

// The presenter's side of createRealtime (ADR-017) on one process and the
// in-memory adapter, with a stand-in screen service. Two replicas on Valkey
// and the real services are in realtime.presenters.live.spec.ts.

const servers: Replica[] = [];
const watchers: Watcher[] = [];
const sockets: SessionSocket[] = [];

afterEach(async () => {
	for (const opened of watchers.splice(0)) {
		opened.close();
	}
	for (const socket of sockets.splice(0)) {
		socket.close();
	}
	await Promise.all(servers.splice(0).map((server) => server.close()));
});

function screenOf(sessionId: string): PresenterScreen {
	return {
		sessionId,
		status: "live",
		joinCode: "ABC234",
		collectionTitle: "Week 12",
		updatedAt: "2027-01-01T10:00:00.000Z",
		question: null,
	};
}

function stateOf(sessionId: string): SessionState {
	return {
		sessionId,
		status: "live",
		currentQuestionId: null,
		questionPhase: null,
		answerRevealed: false,
		resultsShown: false,
		updatedAt: "2027-01-01T10:00:01.000Z",
		qa: { open: false, slot: false, perMinute: 5 },
	};
}

/** Screens for the presenter rows in `paired`, each of its session; `down` fails as an outage does. */
function memoryScreens(paired: Map<string, string>) {
	const control = { down: false, scopes: [] as PresenterScreenScope[] };
	const screens: PresenterScreenService = {
		screen: async (sessionId, scope) => {
			control.scopes.push(scope);
			if (control.down) {
				throw new DependencyUnavailableError("postgres");
			}
			if (!("presenterId" in scope) || paired.get(scope.presenterId) !== sessionId) {
				return undefined;
			}
			return screenOf(sessionId);
		},
	};
	return { screens, control };
}

async function serve(paired: Map<string, string>, secure = false) {
	const test = createTestApp();
	const { screens, control } = memoryScreens(paired);
	const realtime = createRealtime({
		auth: test.auth,
		cookie: { ...TEST_COOKIE, secure },
		sessions: { state: async () => undefined } as never,
		screens,
		participantToken: TEST_PARTICIPANT_TOKEN,
	});
	const server = await listen(test.app, realtime);
	servers.push(server);
	return Object.assign(server, { realtime, control });
}

function presenterCookie(presenterId: string, sessionId: string, name = PRESENTER_COOKIE_NAME) {
	return `${name}=${signPresenterToken({ presenterId, sessionId }, TEST_PARTICIPANT_TOKEN)}`;
}

/** A connected socket that records every event it receives. */
async function watching(server: Replica, cookie: string) {
	const opened = await watcher(server.url, { cookie });
	watchers.push(opened);
	const received: { event: string; payload?: unknown }[] = [];
	opened.socket.onAny((event: string, payload: unknown) => received.push({ event, payload }));
	return { ...opened, received };
}

describe("presenter:watch", () => {
	it("admits a socket whose only credential is a presenter cookie, and acks the screen read by its row", async () => {
		const [presenterId, sessionId] = [randomUUID(), randomUUID()];
		const server = await serve(new Map([[presenterId, sessionId]]));
		const projector = await watching(server, presenterCookie(presenterId, sessionId));

		expect(await projector.presenterWatch()).toEqual({ ok: true, screen: screenOf(sessionId) });
		expect(server.control.scopes.length).toBeGreaterThan(0);
		expect(new Set(server.control.scopes.map((scope) => JSON.stringify(scope)))).toEqual(new Set([JSON.stringify({ presenterId })]));
	});

	it("acks notPaired and joins nothing when the screen service finds no screen for the row", async () => {
		const [presenterId, sessionId] = [randomUUID(), randomUUID()];
		const server = await serve(new Map());
		const projector = await watching(server, presenterCookie(presenterId, sessionId));

		expect(await projector.presenterWatch()).toEqual({ ok: false, error: PRESENTER_SOCKET_ERRORS.notPaired });
		server.realtime.sessionChanged(stateOf(sessionId));
		await quietPeriod(200);
		expect(projector.received).toEqual([]);
	});

	it("reads the __Host- presenter cookie when the site is secure", async () => {
		const [presenterId, sessionId] = [randomUUID(), randomUUID()];
		const server = await serve(new Map([[presenterId, sessionId]]), true);
		// The Origin a browser sends to an https site: the server checks the scheme the Secure cookie implies.
		const origin = server.url.replace("http:", "https:");
		const projector = await watcher(server.url, { cookie: presenterCookie(presenterId, sessionId, SECURE_PRESENTER_COOKIE_NAME), origin });
		watchers.push(projector);

		expect(presenterWatchAckSchema.parse(await projector.presenterWatch())).toMatchObject({ ok: true });
		const plain = client(server.url, { cookie: presenterCookie(presenterId, sessionId), origin });
		sockets.push(plain);
		expect((await connectResult(plain)).connected).toBe(false);
	});

	it("acks the outage sentence when the screen cannot be read", async () => {
		const [presenterId, sessionId] = [randomUUID(), randomUUID()];
		const server = await serve(new Map([[presenterId, sessionId]]));
		const projector = await watching(server, presenterCookie(presenterId, sessionId));
		server.control.down = true;

		expect(await projector.presenterWatch()).toEqual({ ok: false, error: SESSION_SOCKET_ERRORS.serviceUnavailable });
	});

	it("answers watches past the token watch burst as an outage, without reading the screen", async () => {
		const [presenterId, sessionId] = [randomUUID(), randomUUID()];
		const server = await serve(new Map([[presenterId, sessionId]]));
		const projector = await watching(server, presenterCookie(presenterId, sessionId));

		const acks = await Promise.all(Array.from({ length: TOKEN_WATCH_BURST + 3 }, () => projector.presenterWatch()));
		const allowed = acks.filter((ack) => ack.ok).length;
		expect(allowed).toBeGreaterThan(0);
		expect(allowed).toBeLessThanOrEqual(TOKEN_WATCH_BURST);
		expect(acks).toContainEqual({ ok: false, error: SESSION_SOCKET_ERRORS.serviceUnavailable });
		expect(server.control.scopes).toHaveLength(2 * allowed);
	});

	it("refuses session:watch and student:watch from a presenter socket", async () => {
		const [presenterId, sessionId] = [randomUUID(), randomUUID()];
		const server = await serve(new Map([[presenterId, sessionId]]));
		const projector = await watching(server, presenterCookie(presenterId, sessionId));

		expect(await projector.watch(sessionId)).toMatchObject({ ok: false });
		expect(await projector.studentWatch()).toMatchObject({ ok: false });
	});
});

describe("presenter:watch and the plugins (ADR-016)", () => {
	let tick: TestArchive;
	let tock: TestArchive;

	beforeAll(async () => {
		tick = await pluginArchive(TICK);
		tock = await pluginArchive(TOCK);
	});

	it("reads the screen on the plugins newest when the watch starts, both reads included, though they change between them", async () => {
		const [presenterId, sessionId] = [randomUUID(), randomUUID()];
		const installed = new InstalledPlugins([tick]);
		const { host } = hostOver(installed);
		await host.refresh();
		const seen: string[][] = [];
		const screens: PresenterScreenService = {
			screen: async (screenSessionId) => {
				seen.push(idsIn(host));
				if (seen.length === 1) {
					installed.set(tick, tock);
					await host.refresh();
				}
				return screenOf(screenSessionId);
			},
		};
		const test = createTestApp();
		const realtime = createRealtime({
			auth: test.auth,
			cookie: TEST_COOKIE,
			sessions: { state: async () => undefined } as never,
			screens,
			participantToken: TEST_PARTICIPANT_TOKEN,
			pluginHost: host,
		});
		const server = await listen(test.app, realtime);
		servers.push(server);
		const projector = await watching(server, presenterCookie(presenterId, sessionId));

		expect(await projector.presenterWatch()).toMatchObject({ ok: true });
		expect(seen).toEqual([
			[SHORT_TYPE, TICK],
			[SHORT_TYPE, TICK],
		]);

		expect(await projector.presenterWatch()).toMatchObject({ ok: true });
		expect(seen.slice(2)).toEqual([
			[SHORT_TYPE, TICK, TOCK],
			[SHORT_TYPE, TICK, TOCK],
		]);
	});
});

describe("sessionChanged", () => {
	it("sends session:state to the presenter room", async () => {
		const [presenterId, sessionId] = [randomUUID(), randomUUID()];
		const server = await serve(new Map([[presenterId, sessionId]]));
		const projector = await watching(server, presenterCookie(presenterId, sessionId));
		expect(await projector.presenterWatch()).toMatchObject({ ok: true });

		server.realtime.sessionChanged(stateOf(sessionId));
		await quietPeriod(200);
		expect(projector.received).toEqual([{ event: "session:state", payload: stateOf(sessionId) }]);
	});
});

describe("presentersDisconnected", () => {
	it("tells each socket of the given rows presenter:disconnected, then drops it; other rows stay", async () => {
		const sessionId = randomUUID();
		const [revoked, kept] = [randomUUID(), randomUUID()];
		const server = await serve(new Map([[revoked, sessionId], [kept, sessionId]]));
		const dropped = [await watching(server, presenterCookie(revoked, sessionId)), await watching(server, presenterCookie(revoked, sessionId))];
		const stays = await watching(server, presenterCookie(kept, sessionId));
		for (const projector of [...dropped, stays]) {
			expect(await projector.presenterWatch()).toMatchObject({ ok: true });
		}
		const order: string[][] = dropped.map((projector) => {
			const seen: string[] = [];
			projector.socket.on("presenter:disconnected", () => seen.push("presenter:disconnected"));
			projector.socket.on("disconnect", (reason) => seen.push(reason));
			return seen;
		});

		server.realtime.presentersDisconnected([revoked]);
		await quietPeriod(300);
		expect(order).toEqual([
			["presenter:disconnected", "io server disconnect"],
			["presenter:disconnected", "io server disconnect"],
		]);
		expect(stays.socket.connected).toBe(true);
		expect(stays.received).toEqual([]);
	});

	it("does nothing for no rows", async () => {
		const server = await serve(new Map());
		expect(() => server.realtime.presentersDisconnected([])).not.toThrow();
	});
});
