import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mcqQuestion, type McqFixture, week3 } from "../../questionFixtures";
import { httpError, instructor } from "../../utils";

// Acceptance tests for F6 "live sessions" (web, rules 16 and 23-28), written
// from the acceptance criteria and packages/shared/src/sessions.ts before any
// implementation. Each test boots the whole app (App.vue, the real router
// with its guard, the real pages) on fresh modules. Only the two network
// boundaries are faked: axios (vitest.setup.ts) and the `socket.io-client`
// package, whose `io()` returns a fake socket driven by a fake server below.
// The page must use socket.io-client's `io` (named or default export) and the
// contract's events: `session:watch` with an ack, and `session:state` pushes.
// Controls are found by role and accessible name, as assistive technology
// would find them.

global.ResizeObserver = require("resize-observer-polyfill");
// jsdom has no visualViewport; Vuetify's overlays (the dialogs) need one.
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
 * A fake Socket.IO server and client. Sockets connect asynchronously, buffer
 * emits until connected (as socket.io-client does), lose their rooms when the
 * connection drops (as the server does), and answer `session:watch` from
 * `server.states` with the contract's ack.
 */
const realtime = vi.hoisted(() => {
	type Handler = (...args: any[]) => void;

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
		states: new Map<string, {
			sessionId: string
			status: string
			currentQuestionId: string | null
			questionPhase: "open" | "closed" | null
			answerRevealed: boolean
			resultsShown: boolean
			updatedAt: string
			qa: { open: boolean; slot: boolean; perMinute: number }
		}>(),
		/** Every session:watch payload received, in order, with whether the socket was connected. */
		watches: [] as unknown[],
		/** Sends session:state to every connected socket watching the session. */
		push(state: {
			sessionId: string
			status: string
			currentQuestionId: string | null
			questionPhase: "open" | "closed" | null
			answerRevealed: boolean
			resultsShown: boolean
			updatedAt: string
			qa: { open: boolean; slot: boolean; perMinute: number }
		}) {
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
			if (event !== "session:watch") {
				return;
			}
			const [payload] = args;
			const ack = args.find((arg) => typeof arg === "function") as Handler | undefined;
			server.watches.push(payload);
			const id = (payload as { sessionId?: unknown } | null)?.sessionId;
			const state = typeof id === "string" ? server.states.get(id) : undefined;
			if (state) {
				socket.rooms.add(state.sessionId);
			}
			const reply = state ? { ok: true, state: { ...state } } : { ok: false, error: "Session not found." };
			setTimeout(() => ack?.(reply), 0);
		},
		reset() {
			server.sockets.length = 0;
			server.states.clear();
			server.watches.length = 0;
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
type Axios = { get: Mocked, post: Mocked, put: Mocked, patch: Mocked, delete: Mocked };

type SessionFixture = {
	id: string
	collectionId: string
	collectionTitle: string
	joinCode: string
	status: "live" | "ended"
	currentQuestionId: string | null
	questionPhase: "open" | "closed" | null
	answerRevealed: boolean
	resultsShown: boolean
	startedAt: string
	endedAt: string | null
	updatedAt: string
	qa: { enabled: boolean; perMinute: number }
};

const SESSION_ID = "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35";
const COLLECTION = `/api/collections/${week3.id}`;
const START = `${COLLECTION}/sessions`;
const SESSION = `/api/sessions/${SESSION_ID}`;
const CURRENT = `${SESSION}/current-question`;
const CLOSE = `${SESSION}/close-question`;
const END = `${SESSION}/end`;
const sessionPath = `/sessions/${SESSION_ID}`;

const q1 = mcqQuestion(1, { prompt: "What is 2 + 2?" });
const q2 = mcqQuestion(2, { prompt: "Which are prime?" });
const q3 = mcqQuestion(3, { prompt: "Pick a colour" });

function liveSession(overrides: Partial<SessionFixture> = {}): SessionFixture {
	return {
		id: SESSION_ID,
		collectionId: week3.id,
		collectionTitle: week3.title,
		joinCode: "K7PX3M",
		status: "live",
		currentQuestionId: null,
		questionPhase: (overrides.currentQuestionId ?? null) === null ? null : "open",
		answerRevealed: false,
		resultsShown: false,
		startedAt: "2026-11-17T10:00:00.000Z",
		endedAt: null,
		updatedAt: "2026-11-17T10:00:00.000Z",
		qa: { enabled: false, perMinute: 5 },
		...overrides,
	};
}

const stateOf = (s: SessionFixture): State => ({
	sessionId: s.id,
	status: s.status,
	currentQuestionId: s.currentQuestionId,
	questionPhase: s.questionPhase,
	answerRevealed: s.answerRevealed,
	resultsShown: s.resultsShown,
	updatedAt: s.updatedAt,
	qa: { open: false, slot: false, perMinute: 5 },
});

/** As the API does on every change: moves updatedAt forward. */
const later = (iso: string, ms = 1000) => new Date(Date.parse(iso) + ms).toISOString();

let wrapper: VueWrapper | undefined;

type Server = {
	signedIn: boolean
	questions: McqFixture[]
	/** The session as the API holds it; undefined answers 404. */
	session?: SessionFixture
	/** What POST .../sessions answers: 201 new, 200 already live. */
	startStatus: 201 | 200
};

/**
 * The fake API behind axios. Changes made through it are pushed to watchers
 * by the fake Socket.IO server, as the real API does after every change.
 */
function serve(axios: Axios, server: Server) {
	axios.get.mockImplementation(async (url: string) => {
		if (url === "/api/auth/me") {
			if (!server.signedIn) {
				throw httpError(401, { error: "Not signed in." }, url);
			}
			return { status: 200, data: { user: instructor } };
		}
		if (url === "/api/collections") {
			return { status: 200, data: { collections: [week3], hasMore: false } };
		}
		if (url === `${COLLECTION}/questions`) {
			return { status: 200, data: { questions: server.questions } };
		}
		if (url === COLLECTION) {
			return { status: 200, data: { collection: week3 } };
		}
		if (url === SESSION) {
			if (!server.session) {
				throw httpError(404, { error: "Session not found." }, url);
			}
			return { status: 200, data: { session: { ...server.session } } };
		}
		if (/^\/api\/sessions\//.test(url)) {
			throw httpError(404, { error: "Session not found." }, url);
		}
		throw httpError(404, { error: "Collection not found." }, url);
	});
	axios.post.mockImplementation(async (url: string, body: unknown) => {
		if (url === START) {
			expect(body).toEqual({});
			if (server.questions.length === 0) {
				throw httpError(409, { error: "Add a question before starting a session." }, url);
			}
			server.session ??= liveSession();
			realtime.server.states.set(SESSION_ID, stateOf(server.session));
			return { status: server.startStatus, data: { session: { ...server.session } } };
		}
		if (url === CLOSE && server.session) {
			expect(body).toEqual({ questionId: server.session.currentQuestionId });
			if (server.session.status === "ended" || server.session.questionPhase !== "open") {
				throw httpError(409, { error: "There is no open question to close." }, url);
			}
			server.session = {
				...server.session,
				questionPhase: "closed",
				answerRevealed: false,
				updatedAt: later(server.session.updatedAt),
			};
			realtime.server.push(stateOf(server.session));
			return { status: 200, data: { session: { ...server.session } } };
		}
		if (url === END && server.session) {
			expect(body).toEqual({});
			if (server.session.status === "live") {
				server.session = {
					...server.session,
					status: "ended",
					currentQuestionId: null,
					questionPhase: null,
					answerRevealed: false,
					endedAt: "2026-11-17T11:00:00.000Z",
					updatedAt: later(server.session.updatedAt),
				};
				realtime.server.push(stateOf(server.session));
			}
			return { status: 200, data: { session: { ...server.session } } };
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	axios.put.mockImplementation(async (url: string, body: { questionId: string | null }) => {
		if (url === CURRENT && server.session) {
			if (server.session.status === "ended") {
				throw httpError(409, { error: "This session has ended." }, url);
			}
			server.session = {
				...server.session,
				currentQuestionId: body.questionId,
				questionPhase: body.questionId === null ? null : "open",
				answerRevealed: false,
				updatedAt: later(server.session.updatedAt),
			};
			realtime.server.push(stateOf(server.session));
			return { status: 200, data: { session: { ...server.session } } };
		}
		throw httpError(404, { error: "Not found." }, url);
	});
}

async function boot(path: string, overrides: Partial<Server> = {}) {
	vi.resetModules();
	const axios = (await import("axios")).default as unknown as Axios;
	const server: Server = { signedIn: true, questions: [q1, q2, q3], session: liveSession(), startStatus: 201, ...overrides };
	if (server.session) {
		realtime.server.states.set(server.session.id, stateOf(server.session));
	}
	serve(axios, server);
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

function isDisabled(el: HTMLElement): boolean {
	return el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true";
}

async function press(name: RegExp | string, scope: ParentNode = document) {
	control(name, scope).click();
	await settle();
}

function openDialogs(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("[role=dialog], [role=alertdialog]")].filter((el) => !isHidden(el));
}

function theDialog(): HTMLElement {
	const open = openDialogs();
	expect(open, "exactly one open dialog").toHaveLength(1);
	return open[0];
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

function expectAlert(message: string) {
	const shown = innermost(message);
	expect(shown, `"${message}" is shown`).not.toBeNull();
	expect(inLiveRegion(shown, ["alert"]), `"${message}" is in an alert`).toBe(true);
}

function mainText(): string {
	return (document.querySelector("main") ?? document.body).textContent?.replace(/\s+/g, " ") ?? "";
}

function heading(): string {
	return document.querySelector("h1")?.textContent?.trim() ?? "";
}

/** The innermost list item that holds the question's prompt. */
function itemFor(question: McqFixture): HTMLElement {
	const items = [...document.querySelectorAll<HTMLElement>("li")].filter(
		(li) => !isHidden(li) && li.textContent?.includes(question.prompt),
	);
	const item = items.find((li) => ![...li.querySelectorAll("li")].some((inner) => inner.textContent?.includes(question.prompt)));
	if (!item) {
		throw new Error(`no list item for "${question.prompt}"`);
	}
	return item;
}

/** The "Open" button for the nth question: named for it by its number or its prompt. */
function openButton(n: number, question: McqFixture): HTMLElement {
	const found = controls().find((el) => {
		const name = accessibleName(el);
		return /^Open\b/i.test(name) && !/^Open now/i.test(name) && (new RegExp(`question ${n}\\b`, "i").test(name) || name.includes(question.prompt));
	});
	if (!found) {
		throw new Error(`no Open button for question ${n}; have: ${names()}`);
	}
	return found;
}

function openNowItems(): string[] {
	return [q1, q2, q3].filter((q) => /Open now/i.test(itemFor(q).textContent ?? "")).map((q) => q.prompt);
}

const watchesOf = (sessionId: string) =>
	realtime.server.watches.filter((payload) => (payload as { sessionId?: unknown } | null)?.sessionId === sessionId).length;

beforeEach(() => {
	document.body.innerHTML = "";
	realtime.server.reset();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("rule 23: the collection page starts a session", () => {
	test("\"Start session\" posts {} and goes to the new session's page", async () => {
		const { axios, router } = await boot(`/collections/${week3.id}`, { session: undefined });

		const button = control(/^Start session$/i);
		expect(isDisabled(button)).toBe(false);
		await press(/^Start session$/i);

		expect(axios.post).toHaveBeenCalledWith(START, {}, expect.anything());
		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(sessionPath));
	});

	test("goes to the already-live session when the API answers 200 with it", async () => {
		const { router } = await boot(`/collections/${week3.id}`, { startStatus: 200 });

		await press(/^Start session$/i);

		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(sessionPath));
	});

	test("with no questions it is disabled and says why in text tied to the button", async () => {
		const { axios } = await boot(`/collections/${week3.id}`, { questions: [], session: undefined });

		const button = control(/^Start session$/i);
		expect(isDisabled(button)).toBe(true);
		expect(description(button), "the button is described by a visible explanation").toMatch(/question/i);
		button.click();
		await settle();
		expect(axios.post).not.toHaveBeenCalled();
	});

	test("a refused start keeps the page and shows the API's message in an alert", async () => {
		const { axios, router } = await boot(`/collections/${week3.id}`, { session: undefined });
		axios.post.mockRejectedValueOnce(httpError(409, { error: "Add a question before starting a session." }, START));

		await press(/^Start session$/i);

		expect(router.currentRoute.value.path).toBe(`/collections/${week3.id}`);
		expectAlert("Add a question before starting a session.");
	});
});

describe("rule 24: the session page", () => {
	test("needs a signed-in instructor, like the other instructor pages", async () => {
		const { router } = await boot(sessionPath, { signedIn: false });

		expect(router.currentRoute.value.path).toBe("/");
		expect(router.currentRoute.value.query.returnTo).toBe(sessionPath);
	});

	test("shows the collection title as its heading, the join code with a text label, and the status in words", async () => {
		await boot(sessionPath);

		expect(heading()).toBe(week3.title);
		const code = innermost("K7PX3M");
		expect(code, "the join code is shown").not.toBeNull();
		expect(mainText()).toMatch(/Join code/);
		expect(code?.textContent?.trim()).toBe("K7PX3M");
		expect(mainText()).toMatch(/\bLive\b/i);
	});
});

describe("rule 25: opening and closing questions", () => {
	test("lists every question with an Open button named for it, and nothing open yet", async () => {
		await boot(sessionPath);

		for (const [n, q] of [[1, q1], [2, q2], [3, q3]] as const) {
			expect(itemFor(q)).toBeDefined();
			expect(openButton(n, q)).toBeDefined();
		}
		expect(openNowItems()).toEqual([]);
		expect(queryControl(/^Close question$/i)).toBeUndefined();
	});

	test("Open marks the question \"Open now\", opening another moves the mark, \"Close question\" closes it and \"Clear question\" takes it off screen", async () => {
		const { axios } = await boot(sessionPath);

		openButton(1, q1).click();
		await settle();
		expect(axios.put).toHaveBeenLastCalledWith(CURRENT, { questionId: q1.id }, expect.anything());
		expect(openNowItems()).toEqual([q1.prompt]);
		expect(queryControl(/^Close question$/i)).toBeDefined();

		openButton(2, q2).click();
		await settle();
		expect(axios.put).toHaveBeenLastCalledWith(CURRENT, { questionId: q2.id }, expect.anything());
		expect(openNowItems()).toEqual([q2.prompt]);

		// Closing keeps the question on students' screens (ADR-011): it is no longer open, and nothing is cleared.
		await press(/^Close question$/i);
		expect(axios.post).toHaveBeenLastCalledWith(CLOSE, { questionId: q2.id }, expect.anything());
		expect(axios.put).not.toHaveBeenCalledWith(CURRENT, { questionId: null }, expect.anything());
		expect(openNowItems()).toEqual([]);
		expect(queryControl(/^Close question$/i)).toBeUndefined();

		// Clearing takes it off students' screens.
		await press(/^Clear question$/i);
		expect(axios.put).toHaveBeenLastCalledWith(CURRENT, { questionId: null }, expect.anything());
		expect(openNowItems()).toEqual([]);
		expect(queryControl(/^Close question$/i)).toBeUndefined();
		expect(queryControl(/^Clear question$/i)).toBeUndefined();
	});

	test("shows the question that is already open when the page loads", async () => {
		await boot(sessionPath, { session: liveSession({ currentQuestionId: q3.id }) });

		expect(openNowItems()).toEqual([q3.prompt]);
		expect(queryControl(/^Close question$/i)).toBeDefined();
	});
});

describe("rule 26: ending the session", () => {
	test("asks first, with focus on Cancel; Cancel sends nothing", async () => {
		const { axios } = await boot(sessionPath);

		await press(/^End session$/i);
		const dialog = theDialog();
		const cancel = control(/^Cancel$/i, dialog);
		expect(document.activeElement).toBe(cancel);

		await press(/^Cancel$/i, dialog);
		expect(openDialogs()).toHaveLength(0);
		expect(axios.post).not.toHaveBeenCalledWith(END, expect.anything(), expect.anything());
		expect(queryControl(/^End session$/i)).toBeDefined();
	});

	test("confirming ends it: the page says so and the open, close and end controls are gone", async () => {
		const { axios } = await boot(sessionPath, { session: liveSession({ currentQuestionId: q1.id }) });

		await press(/^End session$/i);
		await press(/^End session$/i, theDialog());

		expect(axios.post).toHaveBeenCalledWith(END, {}, expect.anything());
		expect(mainText()).toContain("This session has ended.");
		expect(queryControl(/^Open\b(?! now)/i)).toBeUndefined();
		expect(queryControl(/^Close question$/i)).toBeUndefined();
		expect(queryControl(/^End session$/i)).toBeUndefined();
	});

	test("an ended session loads without controls", async () => {
		await boot(sessionPath, {
			session: liveSession({ status: "ended", endedAt: "2026-11-17T11:00:00.000Z", updatedAt: "2026-11-17T11:00:00.000Z" }),
		});

		expect(heading()).toBe(week3.title);
		expect(mainText()).toContain("This session has ended.");
		expect(queryControl(/^Open\b(?! now)/i)).toBeUndefined();
		expect(queryControl(/^Close question$/i)).toBeUndefined();
		expect(queryControl(/^End session$/i)).toBeUndefined();
	});
});

describe("rule 27: live updates over Socket.IO", () => {
	test("watches the session and shows a change made elsewhere without reloading", async () => {
		const { axios } = await boot(sessionPath);
		await vi.waitFor(() => expect(watchesOf(SESSION_ID)).toBeGreaterThan(0));

		realtime.server.push({
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: q2.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:05:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();
		expect(openNowItems()).toEqual([q2.prompt]);

		realtime.server.push({
			sessionId: SESSION_ID,
			status: "ended",
			currentQuestionId: null,
			questionPhase: null,
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:06:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();
		expect(mainText()).toContain("This session has ended.");
		expect(queryControl(/^End session$/i)).toBeUndefined();
		expect(axios.get.mock.calls.filter(([url]) => url === "/api/auth/me").length, "the page was not reloaded").toBe(1);
	});

	test("says in text when the connection drops, and rewatches and catches up on reconnect", async () => {
		const { server } = await boot(sessionPath);
		await vi.waitFor(() => expect(watchesOf(SESSION_ID)).toBeGreaterThan(0));
		const watchedBefore = watchesOf(SESSION_ID);
		const connected = mainText();

		realtime.server.drop();
		await settle();
		const lost = /connection (lost|dropped|interrupted)|lost (the )?connection|not connected|disconnected|reconnecting|offline/i;
		expect(connected).not.toMatch(lost);
		expect(mainText()).toMatch(lost);

		// Changed elsewhere while this page could not hear it.
		server.session = liveSession({ currentQuestionId: q3.id, updatedAt: "2026-11-17T10:05:00.000Z" });
		realtime.server.states.set(SESSION_ID, stateOf(server.session));

		realtime.server.reconnect();
		await settle();
		await vi.waitFor(() => expect(watchesOf(SESSION_ID)).toBeGreaterThan(watchedBefore));
		await settle();
		expect(openNowItems()).toEqual([q3.prompt]);
		expect(mainText()).not.toMatch(lost);

		realtime.server.push({
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: q1.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: "2026-11-17T10:06:00.000Z",
			qa: { open: false, slot: false, perMinute: 5 },
		});
		await settle();
		expect(openNowItems()).toEqual([q1.prompt]);
	});
});

describe("rule 28: not found and errors", () => {
	test("another instructor's or a missing session shows \"Session not found.\"", async () => {
		await boot(sessionPath, { session: undefined });

		expect(mainText()).toContain("Session not found.");
		expect(mainText()).not.toContain("K7PX3M");
		expect(queryControl(/^End session$/i)).toBeUndefined();
	});

	test("an error from the API is shown in an alert", async () => {
		const { axios } = await boot(sessionPath);
		axios.put.mockRejectedValueOnce(httpError(409, { error: "This session has ended." }, CURRENT));

		openButton(1, q1).click();
		await settle();

		expectAlert("This session has ended.");
	});
});

describe("rule 16: deleting a collection", () => {
	test("the confirmation says its past sessions and their responses are deleted too", async () => {
		await boot("/EducatorHome", { session: undefined });

		await press(/delete.*Week 3 quiz/i);
		const text = theDialog().textContent?.replace(/\s+/g, " ") ?? "";

		expect(text).toMatch(/sessions/i);
		expect(text).toMatch(/responses/i);
	});
});
