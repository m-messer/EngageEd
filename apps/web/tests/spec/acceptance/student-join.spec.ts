import { joinCodeSchema, joinSessionRequestSchema } from "@engageed/shared";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mcqQuestion, week3 } from "../../questionFixtures";
import { deferred, httpError, instructor } from "../../utils";

// Acceptance tests for F7 "student join" (web, criteria 12-17), written from
// the acceptance criteria and packages/shared/src/participants.ts before any
// implementation. Each test boots the whole app (App.vue, the real router
// with its guard, the real pages) on fresh modules. Only the two network
// boundaries are faked: axios (vitest.setup.ts), whose response interceptors
// are run on every failed request as axios would, and the `socket.io-client`
// package, whose `io()` returns a fake socket driven by a fake server below.
// The student pages must use the contract: `POST /api/participants`,
// `GET /api/participants/me`, the `student:watch` event with an ack and the
// `session:state` pushes. Controls and fields are found by role and
// accessible name, as assistive technology would find them.

global.ResizeObserver = require("resize-observer-polyfill");
// jsdom has no visualViewport; Vuetify's overlays need one.
Object.defineProperty(window, "visualViewport", {
	value: {
		width: 360,
		height: 740,
		scale: 1,
		offsetLeft: 0,
		offsetTop: 0,
		pageTop: 0,
		pageLeft: 0,
		addEventListener: () => undefined,
		removeEventListener: () => undefined,
	},
	writable: true,
	configurable: true,
});

type State = {
	sessionId: string
	status: "live" | "ended"
	currentQuestionId: string | null
	questionPhase: "open" | "closed" | null
	answerRevealed: boolean
	resultsShown: boolean
	updatedAt: string
	qa: { open: boolean; slot: boolean; perMinute: number }
};

/**
 * A fake Socket.IO server and client, as in live-sessions.spec.ts. Sockets
 * connect asynchronously, buffer emits until connected, lose their rooms when
 * the connection drops, and answer `session:watch` (an instructor) and
 * `student:watch` (whoever holds the participant cookie, `server.participantOf`)
 * with the contract's ack.
 */
const realtime = vi.hoisted(() => {
	type Handler = (...args: any[]) => void;
	type FakeState = {
		sessionId: string
		status: string
		currentQuestionId: string | null
		questionPhase: "open" | "closed" | null
		answerRevealed: boolean
		resultsShown: boolean
		updatedAt: string
		qa: { open: boolean; slot: boolean; perMinute: number }
	};

	class Emitter {
		private handlers = new Map<string, Handler[]>();
		on(event: string, handler: Handler) {
			this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
			return this;
		}
		once(event: string, handler: Handler) {
			const wrapped: Handler = (...args) => {
				this.off(event, wrapped);
				handler(...args);
			};
			return this.on(event, wrapped);
		}
		off(event?: string, handler?: Handler) {
			if (event === undefined) {
				this.handlers.clear();
			} else if (handler === undefined) {
				this.handlers.delete(event);
			} else {
				this.handlers.set(event, (this.handlers.get(event) ?? []).filter((h) => h !== handler));
			}
			return this;
		}
		removeListener(event: string, handler: Handler) {
			return this.off(event, handler);
		}
		removeAllListeners(event?: string) {
			return this.off(event);
		}
		listeners(event: string) {
			return [...(this.handlers.get(event) ?? [])];
		}
		fire(event: string, ...args: unknown[]) {
			for (const handler of this.listeners(event)) {
				handler(...args);
			}
		}
	}

	const server = {
		sockets: [] as FakeSocket[],
		/** What a watch acks with, by session id. */
		states: new Map<string, FakeState>(),
		/** The session the browser's participant cookie is for; null when it holds none. */
		participantOf: null as string | null,
		/** Every `session:watch` payload received, in order. */
		watches: [] as unknown[],
		/** How many `student:watch` events were received. */
		studentWatches: 0,
		/** Sends session:state to every connected socket watching the session. */
		push(state: FakeState) {
			server.states.set(state.sessionId, state);
			for (const socket of server.sockets) {
				if (socket.connected && socket.rooms.has(state.sessionId)) {
					socket.fire("session:state", { ...state });
				}
			}
		},
		/** The connection drops: every socket disconnects and loses its rooms. */
		drop() {
			for (const socket of server.sockets) {
				if (!socket.connected) {
					continue;
				}
				socket.connected = false;
				socket.disconnected = true;
				socket.rooms.clear();
				socket.dropped = true;
				socket.fire("disconnect", "transport close");
				socket.io.fire("reconnect_attempt", 1);
			}
		},
		/** The connection comes back: dropped sockets reconnect, as socket.io-client does by itself. */
		reconnect() {
			for (const socket of server.sockets) {
				if (!socket.dropped) {
					continue;
				}
				socket.dropped = false;
				server.accept(socket);
				socket.io.fire("reconnect", 1);
			}
		},
		accept(socket: FakeSocket) {
			socket.connected = true;
			socket.disconnected = false;
			socket.id = `fake-${server.sockets.indexOf(socket)}-${Math.random().toString(36).slice(2)}`;
			socket.fire("connect");
			for (const [event, args] of socket.buffer.splice(0)) {
				server.receive(socket, event, args);
			}
		},
		receive(socket: FakeSocket, event: string, args: unknown[]) {
			const ack = args.find((arg) => typeof arg === "function") as Handler | undefined;
			if (event === "session:watch") {
				const [payload] = args;
				server.watches.push(payload);
				const id = (payload as { sessionId?: unknown } | null)?.sessionId;
				const state = typeof id === "string" ? server.states.get(id) : undefined;
				if (state) {
					socket.rooms.add(state.sessionId);
				}
				const reply = state ? { ok: true, state: { ...state } } : { ok: false, error: "Session not found." };
				setTimeout(() => ack?.(reply), 0);
				return;
			}
			if (event === "student:watch") {
				server.studentWatches++;
				const state = server.participantOf ? server.states.get(server.participantOf) : undefined;
				if (state) {
					socket.rooms.add(state.sessionId);
				}
				const reply = state ? { ok: true, state: { ...state } } : { ok: false, error: "You have not joined this session." };
				setTimeout(() => ack?.(reply), 0);
			}
		},
		reset() {
			server.sockets.length = 0;
			server.states.clear();
			server.watches.length = 0;
			server.studentWatches = 0;
			server.participantOf = null;
		},
	};

	class FakeSocket extends Emitter {
		connected = false;
		disconnected = true;
		dropped = false;
		closed = false;
		id: string | undefined;
		rooms = new Set<string>();
		buffer: [string, unknown[]][] = [];
		/** The Manager: reconnect events are emitted here. */
		io = new Emitter();
		constructor(public url: unknown, public options: Record<string, unknown> | undefined) {
			super();
		}
		get active() {
			return !this.closed;
		}
		connect() {
			this.closed = false;
			if (!this.connected) {
				setTimeout(() => !this.closed && !this.connected && server.accept(this), 0);
			}
			return this;
		}
		open() {
			return this.connect();
		}
		emit(event: string, ...args: unknown[]) {
			if (this.connected) {
				server.receive(this, event, args);
			} else {
				this.buffer.push([event, args]);
			}
			return this;
		}
		emitWithAck(event: string, ...args: unknown[]) {
			return new Promise((resolve) => this.emit(event, ...args, resolve));
		}
		timeout(_ms: number) {
			return {
				emit: (event: string, ...args: unknown[]) => {
					const last = args.at(-1);
					if (typeof last === "function") {
						return this.emit(event, ...args.slice(0, -1), (response: unknown) => (last as Handler)(null, response));
					}
					return this.emit(event, ...args);
				},
				emitWithAck: (event: string, ...args: unknown[]) => this.emitWithAck(event, ...args),
			};
		}
		disconnect() {
			this.closed = true;
			const was = this.connected;
			this.connected = false;
			this.disconnected = true;
			this.rooms.clear();
			if (was) {
				this.fire("disconnect", "io client disconnect");
			}
			return this;
		}
		close() {
			return this.disconnect();
		}
	}

	return { server, FakeSocket };
});

vi.mock("socket.io-client", () => {
	const io = (url?: unknown, options?: Record<string, unknown>) => {
		const socket = new realtime.FakeSocket(typeof url === "string" ? url : undefined, typeof url === "object" ? (url as Record<string, unknown>) : options);
		realtime.server.sockets.push(socket);
		const opts = (typeof url === "object" ? url : options) as { autoConnect?: boolean } | undefined;
		if (opts?.autoConnect !== false) {
			socket.connect();
		}
		return socket;
	};
	return { io, connect: io, default: io };
});

type Mocked = ReturnType<typeof vi.fn>;
type Handler = (...args: unknown[]) => Promise<unknown>;
type Axios = {
	get: Mocked
	post: Mocked
	put: Mocked
	patch: Mocked
	delete: Mocked
	interceptors: { response: { use: Mocked } }
};

const CODE = "K7PX3M";
const OTHER_CODE = "Q4WN8R";
const SESSION_ID = "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35";
const OTHER_SESSION_ID = "8b2e4f6a-1c3d-4e5f-9a7b-0c2d4e6f8a1b";
const PARTICIPANT_ID = "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const NEW_PARTICIPANT_ID = "6e5d4c3b-2a19-4f08-b7c6-d5e4f3a2b1c0";
const JOIN = "/api/participants";
const ME = "/api/participants/me";
const NOT_JOINED = "You have not joined a session.";
const NO_LIVE_SESSION = "No live session has that join code.";
const STARTED = "2026-11-19T10:00:00.000Z";

/** As the API does on every change: moves updatedAt forward. */
const later = (iso: string, ms = 1000) => new Date(Date.parse(iso) + ms).toISOString();

type LiveSession = { id: string, joinCode: string, collectionTitle: string, status: "live" | "ended", updatedAt: string };
type Joined = { id: string, displayName: string, sessionId: string };

type Server = {
	/** The instructor's sign-in, for the instructor pages. */
	signedIn: boolean
	/** The sessions the API knows, by join code. */
	sessions: LiveSession[]
	/** The participant the browser's cookie holds, if any. */
	participant: Joined | null
};

const stateOf = (s: LiveSession): State => ({
	sessionId: s.id,
	status: s.status,
	currentQuestionId: null,
	questionPhase: null,
	answerRevealed: false,
	resultsShown: false,
	updatedAt: s.updatedAt,
	qa: { open: false, slot: false, perMinute: 5 },
});

function liveSession(overrides: Partial<LiveSession> = {}): LiveSession {
	return { id: SESSION_ID, joinCode: CODE, collectionTitle: week3.title, status: "live", updatedAt: STARTED, ...overrides };
}

/** `participantSessionResponseSchema` for a participant of a session. */
function participantResponse(participant: Joined, session: LiveSession) {
	return {
		participant: { id: participant.id, displayName: participant.displayName },
		session: { ...stateOf(session), joinCode: session.joinCode, collectionTitle: session.collectionTitle },
	};
}

/** The instructor's view of a session (`sessionSchema`) for the session page. */
function instructorSession(s: LiveSession) {
	return {
		id: s.id,
		collectionId: week3.id,
		collectionTitle: s.collectionTitle,
		joinCode: s.joinCode,
		status: s.status,
		currentQuestionId: null,
		questionPhase: null,
		answerRevealed: false,
		resultsShown: false,
		startedAt: STARTED,
		endedAt: s.status === "ended" ? later(STARTED) : null,
		updatedAt: s.updatedAt,
		qa: { enabled: false, perMinute: 5 },
	};
}

let wrapper: VueWrapper | undefined;

/**
 * The fake API behind axios, following the contract: joining a live
 * session's code sets the participant cookie (201, or 200 with the same
 * participant renamed when the cookie is already for that session); `me`
 * answers for the cookie's participant or 401.
 */
function serve(axios: Axios, server: Server) {
	const sessionFor = (id: string) => server.sessions.find((s) => s.id === id);

	axios.get.mockImplementation(async (url: string) => {
		if (url === "/api/auth/me") {
			if (!server.signedIn) {
				throw httpError(401, { error: "Not signed in." }, url);
			}
			return { status: 200, data: { user: instructor } };
		}
		if (url === ME) {
			const session = server.participant && sessionFor(server.participant.sessionId);
			if (!server.participant || !session) {
				throw httpError(401, { error: NOT_JOINED }, url);
			}
			return { status: 200, data: participantResponse(server.participant, session) };
		}
		if (url === "/api/collections") {
			return { status: 200, data: { collections: [week3], hasMore: false } };
		}
		if (url === `/api/collections/${week3.id}/questions`) {
			return { status: 200, data: { questions: [mcqQuestion(1)] } };
		}
		if (url === `/api/collections/${week3.id}`) {
			return { status: 200, data: { collection: week3 } };
		}
		const sessionPage = /^\/api\/sessions\/([^/]+)$/.exec(url);
		const found = sessionPage && sessionFor(decodeURIComponent(sessionPage[1]));
		if (found && server.signedIn) {
			return { status: 200, data: { session: instructorSession(found) } };
		}
		throw httpError(404, { error: "Not found." }, url);
	});

	axios.post.mockImplementation(async (url: string, body: unknown) => {
		if (url === JOIN) {
			const parsed = joinSessionRequestSchema.safeParse(body);
			if (!parsed.success) {
				throw httpError(400, { error: parsed.error.issues[0]?.message ?? "Invalid request." }, url);
			}
			const session = server.sessions.find((s) => s.joinCode === parsed.data.joinCode && s.status === "live");
			if (!session) {
				throw httpError(404, { error: NO_LIVE_SESSION }, url);
			}
			const same = server.participant?.sessionId === session.id;
			server.participant = {
				id: same ? server.participant!.id : server.participant ? NEW_PARTICIPANT_ID : PARTICIPANT_ID,
				displayName: parsed.data.displayName,
				sessionId: session.id,
			};
			realtime.server.participantOf = session.id;
			return { status: same ? 200 : 201, data: participantResponse(server.participant, session) };
		}
		throw httpError(404, { error: "Not found." }, url);
	});
}

/**
 * Runs the response interceptors the app registered on every failed request,
 * as axios does, so the router guard's 401 handling is exercised for real.
 */
function runInterceptors(axios: Axios) {
	const onRejected = () =>
		axios.interceptors.response.use.mock.calls
			.map((call) => call[1] as ((error: unknown) => unknown) | undefined)
			.filter((handler): handler is (error: unknown) => unknown => typeof handler === "function");
	for (const method of ["get", "post"] as const) {
		const impl = axios[method].getMockImplementation() as Handler | undefined;
		if (!impl) {
			continue;
		}
		axios[method].mockImplementation(async (...args: unknown[]) => {
			try {
				return await impl(...args);
			} catch (error) {
				let result: Promise<unknown> = Promise.reject(error);
				for (const handler of onRejected()) {
					result = result.catch(handler);
				}
				return result;
			}
		});
	}
}

async function boot(path: string, overrides: Partial<Server> = {}) {
	vi.resetModules();
	const axios = (await import("axios")).default as unknown as Axios;
	const server: Server = { signedIn: false, sessions: [liveSession()], participant: null, ...overrides };
	for (const s of server.sessions) {
		realtime.server.states.set(s.id, stateOf(s));
	}
	realtime.server.participantOf = server.participant?.sessionId ?? null;
	serve(axios, server);
	runInterceptors(axios);
	const { createVuetify } = await import("vuetify");
	const components = await import("vuetify/components");
	const directives = await import("vuetify/directives");
	const router = (await import("../../../src/router")).default;
	const App = (await import("../../../src/App.vue")).default;

	await router.push(path);
	wrapper = mount(App, {
		global: { plugins: [createVuetify({ components, directives }), router] },
		attachTo: document.body,
	});
	await router.isReady();
	await settle();
	return { axios, router, server };
}

/** Unmounts the app and boots it again on the same fake API: a page reload. */
async function reload(path: string, server: Server) {
	wrapper?.unmount();
	wrapper = undefined;
	document.body.innerHTML = "";
	// A real reload starts with no requests made; the mocked axios survives
	// vi.resetModules() with its call history, so forget the posts before it.
	((await import("axios")).default as unknown as Axios).post.mockClear();
	return boot(path, server);
}

async function settle() {
	for (let i = 0; i < 8; i++) {
		await flushPromises();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

// Accessibility-tree style queries.

function accessibleName(el: Element): string {
	const labelledBy = el.getAttribute("aria-labelledby");
	if (labelledBy) {
		const text = labelledBy
			.split(/\s+/)
			.map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
			.join(" ")
			.trim();
		if (text) {
			return text;
		}
	}
	const ariaLabel = el.getAttribute("aria-label")?.trim();
	if (ariaLabel) {
		return ariaLabel;
	}
	if (el instanceof HTMLImageElement) {
		return el.alt.trim();
	}
	if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
		return [...(el.labels ?? [])].map((label) => label.textContent?.trim() ?? "").find(Boolean) ?? "";
	}
	return el.textContent?.replace(/\s+/g, " ").trim() ?? "";
}

function description(el: Element): string {
	return (el.getAttribute("aria-describedby") ?? "")
		.split(/\s+/)
		.filter(Boolean)
		.map((id) => document.getElementById(id))
		.filter((node): node is HTMLElement => node !== null && !isHidden(node))
		.map((node) => node.textContent?.trim() ?? "")
		.join(" ");
}

function isHidden(el: Element): boolean {
	for (let node: Element | null = el; node; node = node.parentElement) {
		if (node.getAttribute("aria-hidden") === "true") {
			return true;
		}
		if (node instanceof HTMLElement && (node.style.display === "none" || node.hidden)) {
			return true;
		}
		if (node.classList.contains("v-overlay") && !node.classList.contains("v-overlay--active")) {
			return true;
		}
	}
	return false;
}

function controls(scope: ParentNode = document): HTMLElement[] {
	return [...scope.querySelectorAll<HTMLElement>("button, a[href], [role=button], [role=link]")].filter((el) => !isHidden(el));
}

function names(scope: ParentNode = document): string {
	return controls(scope).map((el) => JSON.stringify(accessibleName(el))).join(", ");
}

function queryControl(name: RegExp | string, scope: ParentNode = document): HTMLElement | undefined {
	return controls(scope).find((el) => (typeof name === "string" ? accessibleName(el) === name : name.test(accessibleName(el))));
}

function control(name: RegExp | string, scope: ParentNode = document): HTMLElement {
	const found = queryControl(name, scope);
	if (!found) {
		throw new Error(`no control named ${name}; have: ${names(scope)}`);
	}
	return found;
}

function fields(scope: ParentNode = document): HTMLInputElement[] {
	return [...scope.querySelectorAll<HTMLInputElement>("input:not([type=hidden]), textarea")].filter(
		(el) => !isHidden(el) && el.tabIndex >= 0,
	);
}

function queryField(name: RegExp): HTMLInputElement | undefined {
	return fields().find((el) => name.test(accessibleName(el)));
}

function field(name: RegExp): HTMLInputElement {
	const found = queryField(name);
	if (!found) {
		throw new Error(`no field named ${name}; have: ${fields().map((el) => JSON.stringify(accessibleName(el))).join(", ")}`);
	}
	return found;
}

async function type(el: HTMLInputElement, value: string) {
	el.value = value;
	el.dispatchEvent(new Event("input", { bubbles: true }));
	await settle();
}

function inLiveRegion(el: Element | null, roles: string[]): boolean {
	for (let node = el; node; node = node.parentElement) {
		const role = node.getAttribute("role");
		const live = node.getAttribute("aria-live");
		if ((role && roles.includes(role)) || (live && live !== "off" && roles.includes(live === "assertive" ? "alert" : "status"))) {
			return true;
		}
	}
	return false;
}

function innermost(text: string | RegExp): Element | null {
	const has = (el: Element) => (typeof text === "string" ? el.textContent?.includes(text) : text.test(el.textContent ?? "")) ?? false;
	const all = [...document.body.querySelectorAll("*")].filter((el) => has(el) && !isHidden(el));
	return all.find((el) => ![...el.children].some(has)) ?? null;
}

function mainText(): string {
	return (document.querySelector("main") ?? document.body).textContent?.replace(/\s+/g, " ") ?? "";
}

const CODE_FIELD = /join code/i;
const NAME_FIELD = /name/i;
const JOIN_BUTTON = /^Join\b/i;
const YOURE_IN = (name: string) => new RegExp(`You[’']re in as ${name}`);
const WAITING = /wait/i;

const joinCalls = (axios: Axios) => axios.post.mock.calls.filter(([url]) => url === JOIN);
const meCalls = (axios: Axios) => axios.get.mock.calls.filter(([url]) => url === ME).length;

async function fillAndJoin(name: string, code?: string) {
	if (code !== undefined) {
		await type(field(CODE_FIELD), code);
	}
	await type(field(NAME_FIELD), name);
	control(JOIN_BUTTON).click();
	await settle();
}

beforeEach(() => {
	document.body.innerHTML = "";
	realtime.server.reset();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("criterion 12: the join pages", () => {
	test("/join asks for the join code and a display name in labelled fields, without signing in", async () => {
		const { axios, router } = await boot("/join");

		expect(router.currentRoute.value.path).toBe("/join");
		expect(field(CODE_FIELD)).toBeDefined();
		expect(field(NAME_FIELD)).not.toBe(field(CODE_FIELD));
		expect(control(JOIN_BUTTON)).toBeDefined();
		expect(axios.get.mock.calls.filter(([url]) => url === "/api/auth/me"), "no instructor session check").toHaveLength(0);
	});

	test("/join/:code shows the code and asks only for the name", async () => {
		const { router } = await boot(`/join/${CODE}`);

		expect(router.currentRoute.value.path).toBe(`/join/${CODE}`);
		expect(innermost(CODE), "the code is shown").not.toBeNull();
		expect(queryField(CODE_FIELD), "no join code field").toBeUndefined();
		expect(fields().map(accessibleName)).toEqual([expect.stringMatching(NAME_FIELD)]);
		expect(control(JOIN_BUTTON)).toBeDefined();
	});

	test("joining from /join posts the code and name as JSON and goes to that session's link", async () => {
		const { axios, router } = await boot("/join");

		await fillAndJoin("Sam", CODE);

		expect(joinCalls(axios)).toHaveLength(1);
		const [, body, options] = joinCalls(axios)[0] as [string, { joinCode: string, displayName: string }, { headers?: Record<string, string> }];
		expect(joinCodeSchema.parse(body.joinCode)).toBe(CODE);
		expect(body.displayName.trim()).toBe("Sam");
		expect(options?.headers?.["Content-Type"]).toBe("application/json");
		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(`/join/${CODE}`));
	});

	test("a code typed in lower case with spaces is accepted", async () => {
		const { axios } = await boot("/join");

		await fillAndJoin("Sam", ` ${CODE.toLowerCase()} `);

		expect(joinCalls(axios)).toHaveLength(1);
		expect(mainText()).toMatch(YOURE_IN("Sam"));
	});

	test("joining from /join/:code posts that code with the name", async () => {
		const { axios } = await boot(`/join/${CODE}`);

		await fillAndJoin("Sam");

		expect(joinCalls(axios)).toHaveLength(1);
		const [, body] = joinCalls(axios)[0] as [string, { joinCode: string, displayName: string }];
		expect(joinCodeSchema.parse(body.joinCode)).toBe(CODE);
		expect(body.displayName.trim()).toBe("Sam");
	});

	test("the fields are in a form, so pressing Enter joins", async () => {
		const { axios } = await boot(`/join/${CODE}`);

		const name = field(NAME_FIELD);
		await type(name, "Sam");
		const form = name.closest("form");
		expect(form, "the name field is in a form").not.toBeNull();
		form!.requestSubmit();
		await settle();

		expect(joinCalls(axios)).toHaveLength(1);
		expect(mainText()).toMatch(YOURE_IN("Sam"));
	});

	test("an empty name is refused with an announced message and joins nobody", async () => {
		const { server } = await boot(`/join/${CODE}`);

		control(JOIN_BUTTON).click();
		await settle();

		const shown = innermost("You must enter your name.");
		expect(shown, "the contract's message is shown").not.toBeNull();
		expect(inLiveRegion(shown, ["alert", "status"]), "the message is announced").toBe(true);
		expect(server.participant).toBeNull();
		expect(mainText()).not.toMatch(/You[’']re in as/);
	});

	test("a malformed code is refused with the contract's message at the code field", async () => {
		const { server } = await boot("/join");

		await fillAndJoin("Sam", "ABC");

		const codeField = field(CODE_FIELD);
		expect(description(codeField)).toContain("A join code is 6 letters and digits.");
		expect(server.participant).toBeNull();
		expect(field(NAME_FIELD).value).toBe("Sam");
	});

	test("pressing Join twice while the first join is on its way joins once", async () => {
		const { axios } = await boot(`/join/${CODE}`);
		const pending = deferred<unknown>();
		const original = axios.post.getMockImplementation() as Handler;
		axios.post.mockImplementation(async (url: string, body: unknown, options: unknown) => {
			if (url === JOIN) {
				await pending.promise;
			}
			return original(url, body, options);
		});

		await type(field(NAME_FIELD), "Sam");
		control(JOIN_BUTTON).click();
		await flushPromises();
		const again = queryControl(JOIN_BUTTON);
		again?.click();
		await flushPromises();
		pending.resolve(undefined);
		await settle();

		expect(joinCalls(axios)).toHaveLength(1);
		expect(mainText()).toMatch(YOURE_IN("Sam"));
	});
});

describe("criterion 13: joined, and reloading", () => {
	test("after joining the student sees \"You're in as {name}\" and a waiting message, without the form", async () => {
		await boot("/join");

		await fillAndJoin("Sam", CODE);

		expect(mainText()).toMatch(YOURE_IN("Sam"));
		expect(mainText()).toMatch(WAITING);
		expect(queryField(NAME_FIELD), "the form is gone").toBeUndefined();
		expect(queryControl(JOIN_BUTTON)).toBeUndefined();
	});

	test("reloading the session's link shows the same name without the form", async () => {
		const { server } = await boot("/join");
		await fillAndJoin("Sam", CODE);

		const { axios } = await reload(`/join/${CODE}`, server);

		expect(meCalls(axios), "asked who the participant is").toBeGreaterThan(0);
		expect(mainText()).toMatch(YOURE_IN("Sam"));
		expect(mainText()).toMatch(WAITING);
		expect(queryField(NAME_FIELD), "no form").toBeUndefined();
		expect(queryControl(JOIN_BUTTON)).toBeUndefined();
		expect(joinCalls(axios), "nothing was posted again").toHaveLength(0);
	});

	test("a cookie for another session shows the form for this one, and joining replaces it", async () => {
		const other = liveSession({ id: OTHER_SESSION_ID, joinCode: OTHER_CODE, collectionTitle: "Another class" });
		const { server } = await boot(`/join/${CODE}`, {
			sessions: [liveSession(), other],
			participant: { id: PARTICIPANT_ID, displayName: "Old name", sessionId: OTHER_SESSION_ID },
		});

		expect(mainText()).not.toMatch(/You[’']re in as/);
		await fillAndJoin("Sam");

		expect(server.participant).toEqual({ id: NEW_PARTICIPANT_ID, displayName: "Sam", sessionId: SESSION_ID });
		expect(mainText()).toMatch(YOURE_IN("Sam"));
	});

	test("without a participant cookie (me answers 401) the form is shown and nobody is sent to sign in", async () => {
		const { axios, router } = await boot(`/join/${CODE}`);

		expect(meCalls(axios), "asked who the participant is").toBeGreaterThan(0);
		expect(router.currentRoute.value.path).toBe(`/join/${CODE}`);
		expect(field(NAME_FIELD)).toBeDefined();
		expect(control(JOIN_BUTTON)).toBeDefined();
	});

	test("a signed-in instructor who opens a join link without a participant cookie is not signed out or redirected", async () => {
		const { axios, router } = await boot("/EducatorHome", { signedIn: true });
		await vi.waitFor(() => expect(mainText()).toContain(week3.title));

		await router.push(`/join/${CODE}`);
		await settle();

		expect(meCalls(axios), "asked who the participant is").toBeGreaterThan(0);
		expect(router.currentRoute.value.path).toBe(`/join/${CODE}`);
		expect(field(NAME_FIELD)).toBeDefined();

		await router.push("/EducatorHome");
		await settle();
		expect(router.currentRoute.value.path, "still signed in as the instructor").toBe("/EducatorHome");
	});
});

describe("criterion 14: the session ends while the student waits", () => {
	test("watches the session and says it has ended, without a reload, in an aria-live region", async () => {
		const { axios } = await boot("/join");
		await fillAndJoin("Sam", CODE);
		await vi.waitFor(() => expect(realtime.server.studentWatches).toBeGreaterThan(0));
		expect(mainText()).not.toMatch(/has ended/i);

		realtime.server.push({
			sessionId: SESSION_ID,
			status: "ended",
			currentQuestionId: null,
			questionPhase: null,
			answerRevealed: false,
			resultsShown: false,
			updatedAt: later(STARTED),
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();

		const shown = innermost(/has ended/i);
		expect(shown, "the waiting view says the session has ended").not.toBeNull();
		expect(inLiveRegion(shown, ["status", "alert"]), "said in a live region").toBe(true);
		expect(meCalls(axios), "no reload").toBeLessThanOrEqual(1);
	});

	test("a reloaded student whose session has ended is told so", async () => {
		await boot(`/join/${CODE}`, {
			sessions: [liveSession({ status: "ended", updatedAt: later(STARTED) })],
			participant: { id: PARTICIPANT_ID, displayName: "Sam", sessionId: SESSION_ID },
		});

		expect(innermost(/has ended/i)).not.toBeNull();
	});

	test("after a dropped connection it watches again and learns the session ended meanwhile", async () => {
		await boot(`/join/${CODE}`, { participant: { id: PARTICIPANT_ID, displayName: "Sam", sessionId: SESSION_ID } });
		await vi.waitFor(() => expect(realtime.server.studentWatches).toBeGreaterThan(0));
		const watchedBefore = realtime.server.studentWatches;

		realtime.server.drop();
		await settle();
		// Ended while this phone could not hear it.
		realtime.server.states.set(SESSION_ID, {
			sessionId: SESSION_ID,
			status: "ended",
			currentQuestionId: null,
			questionPhase: null,
			answerRevealed: false,
			resultsShown: false,
			updatedAt: later(STARTED),
			qa: { open: false, slot: false, perMinute: 5 },
		});
		realtime.server.reconnect();
		await settle();

		expect(realtime.server.studentWatches).toBeGreaterThan(watchedBefore);
		expect(innermost(/has ended/i)).not.toBeNull();
	});

	test("uses the participant's socket watch, never the instructor's", async () => {
		await boot(`/join/${CODE}`, { participant: { id: PARTICIPANT_ID, displayName: "Sam", sessionId: SESSION_ID } });
		await vi.waitFor(() => expect(realtime.server.studentWatches).toBeGreaterThan(0));

		expect(realtime.server.watches).toEqual([]);
	});
});

describe("criterion 15: a bad or ended code", () => {
	test("an unknown code shows the API's error at the code field and keeps the name typed", async () => {
		await boot("/join");

		await fillAndJoin("Sam", "ZZZZZZ");

		const codeField = field(CODE_FIELD);
		expect(description(codeField)).toContain(NO_LIVE_SESSION);
		expect(inLiveRegion(innermost(NO_LIVE_SESSION), ["alert", "status"]), "the error is announced").toBe(true);
		expect(field(NAME_FIELD).value).toBe("Sam");
		expect(mainText()).not.toMatch(/You[’']re in as/);
	});

	test("an ended session's link shows the API's error and keeps the name typed", async () => {
		await boot(`/join/${CODE}`, { sessions: [liveSession({ status: "ended", updatedAt: later(STARTED) })] });

		await fillAndJoin("Sam");

		const shown = innermost(NO_LIVE_SESSION);
		expect(shown, "the API's error is shown").not.toBeNull();
		expect(inLiveRegion(shown, ["alert", "status"]), "the error is announced").toBe(true);
		expect(field(NAME_FIELD).value).toBe("Sam");
	});

	test("too many joins shows the API's error and keeps the name typed", async () => {
		const { axios } = await boot(`/join/${CODE}`);
		const message = "Too many attempts to join. Try again in a few minutes.";
		axios.post.mockRejectedValueOnce(httpError(429, { error: message }, JOIN));

		await fillAndJoin("Sam");

		const shown = innermost(message);
		expect(shown).not.toBeNull();
		expect(inLiveRegion(shown, ["alert", "status"])).toBe(true);
		expect(field(NAME_FIELD).value).toBe("Sam");
	});
});

describe("criterion 16: the instructor's session page shows a QR code", () => {
	const sessionPath = `/sessions/${SESSION_ID}`;

	test("while live: a QR code image named for the join link, and the absolute link as visible text", async () => {
		await boot(sessionPath, { signedIn: true });

		const url = `${window.location.origin}/join/${CODE}`;
		const images = [...document.querySelectorAll<HTMLElement>("img, [role=img]")].filter((el) => !isHidden(el));
		const qr = images.find((el) => /QR/i.test(accessibleName(el)) && /join/i.test(accessibleName(el)));
		expect(qr, `a QR code image named for the join link; have: ${images.map((el) => JSON.stringify(accessibleName(el))).join(", ")}`).toBeDefined();
		if (qr instanceof HTMLImageElement) {
			expect(qr.getAttribute("src")).toBeTruthy();
		}
		expect(mainText()).toContain(url);
		expect(mainText()).toContain(CODE);
	});

	test("once ended: no QR code and no join link", async () => {
		await boot(sessionPath, { signedIn: true, sessions: [liveSession({ status: "ended", updatedAt: later(STARTED) })] });

		expect(mainText()).toContain("This session has ended.");
		const images = [...document.querySelectorAll<HTMLElement>("img, [role=img]")].filter((el) => !isHidden(el));
		expect(images.filter((el) => /QR/i.test(accessibleName(el)))).toEqual([]);
		expect(mainText()).not.toContain(`/join/${CODE}`);
	});
});

describe("criterion 17: the sign-in page links to /join", () => {
	test("a signed-out visitor sees a link to join a session", async () => {
		await boot("/");

		const link = controls().find((el) => el.tagName === "A" && el.getAttribute("href") === "/join");
		expect(link, `a link to /join; have: ${names()}`).toBeDefined();
		expect(accessibleName(link!)).toMatch(/join/i);
	});
});
