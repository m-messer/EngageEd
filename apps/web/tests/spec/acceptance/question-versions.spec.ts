import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mcqQuestion, type McqFixture, week2, week3 } from "../../questionFixtures";
import { httpError, instructor } from "../../utils";

// Acceptance tests for F10 "question versions" (web, criterion 9), written
// from the acceptance criteria, ADR-010 and packages/shared before any
// implementation. A question is locked only while it is on screen in a live
// session (`inUse`); having responses (`hasResponses`) no longer locks it, and
// deleting it keeps past sessions' results. The session page reads
// `GET /api/sessions/:sessionId/pins` and says, beside a question edited since
// the session pinned it, whether reopening shows the edit or it shows from the
// next session. Each test boots the whole app (App.vue, the real router and
// pages) on fresh modules. Only axios (vitest.setup.ts) and the
// `socket.io-client` package are faked. Controls are found by role and
// accessible name, as assistive technology would find them.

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
 * A fake Socket.IO server and client, enough for the session page to watch a
 * session: sockets connect asynchronously, buffer emits until connected, and
 * answer `session:watch` from `server.states` with the contract's ack.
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
				this.handlers.set(event, (this.handlers.get(event) ?? []).filter((existing) => existing !== handler));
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
		states: new Map<string, {
			sessionId: string
			status: string
			currentQuestionId: string | null
			questionPhase: "open" | "closed" | null
			answerRevealed: boolean
			resultsShown: boolean
			updatedAt: string
		}>(),
		push(state: {
			sessionId: string
			status: string
			currentQuestionId: string | null
			questionPhase: "open" | "closed" | null
			answerRevealed: boolean
			resultsShown: boolean
			updatedAt: string
		}) {
			server.states.set(state.sessionId, state);
			for (const socket of server.sockets) {
				if (socket.connected && socket.rooms.has(state.sessionId)) {
					socket.fire("session:state", { ...state });
				}
			}
		},
		accept(socket: FakeSocket) {
			socket.connected = true;
			socket.disconnected = false;
			socket.id = `fake-${server.sockets.indexOf(socket)}`;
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
			const sessionId = (payload as { sessionId?: unknown } | null)?.sessionId;
			const state = typeof sessionId === "string" ? server.states.get(sessionId) : undefined;
			if (state) {
				socket.rooms.add(state.sessionId);
			}
			const reply = state ? { ok: true, state: { ...state } } : { ok: false, error: "Session not found." };
			setTimeout(() => ack?.(reply), 0);
		},
		reset() {
			server.sockets.length = 0;
			server.states.clear();
		},
	};

	class FakeSocket extends Emitter {
		connected = false;
		disconnected = true;
		closed = false;
		id: string | undefined;
		rooms = new Set<string>();
		buffer: [string, unknown[]][] = [];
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
		timeout(_milliseconds: number) {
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
			const wasConnected = this.connected;
			this.connected = false;
			this.disconnected = true;
			this.rooms.clear();
			if (wasConnected) {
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
		const socketOptions = (typeof url === "object" ? url : options) as { autoConnect?: boolean } | undefined;
		if (socketOptions?.autoConnect !== false) {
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

type PinFixture = { questionId: string, editedSincePinned: boolean, answeredInSession: boolean };

const SESSION_ID = "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35";
const COLLECTION = `/api/collections/${week3.id}`;
const QUESTIONS = `${COLLECTION}/questions`;
const questionUrl = (id: string) => `${QUESTIONS}/${id}`;
const SESSION = `/api/sessions/${SESSION_ID}`;
const PINS = `${SESSION}/pins`;
const CURRENT = `${SESSION}/current-question`;
const CLOSE = `${SESSION}/close-question`;
const listPath = `/collections/${week3.id}`;
const editPath = (id: string) => `${listPath}/questions/${id}`;
const sessionPath = `/sessions/${SESSION_ID}`;

// The API's 409 messages (apps/api/src/routes/questions.ts). The has-responses ones are gone (ADR-010).
const OPEN_NO_EDIT = "This question is open in a session and can no longer be changed.";
const OPEN_NO_DELETE = "This question is open in a session and cannot be deleted.";

// What the session page says beside a question edited since this session pinned it.
const REOPEN_SHOWS_EDIT = "Reopen to show the edited version";
const SHOWS_NEXT_SESSION = "Edited: shows from the next session";

// The in-use note: on screen in a live session now, and how to unlock it.
const IN_USE_NOTE = [/live session/i, /another question/i, /\bclos(e|ing)\b/i];
// The delete confirmation of a question with responses: past sessions' results are kept.
const RESULTS_KEPT = [/(past|earlier|previous) sessions?/i, /results/i, /\b(kept|keeps|keep)\b/i];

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

const stateOf = (session: SessionFixture): State => ({
	sessionId: session.id,
	status: session.status,
	currentQuestionId: session.currentQuestionId,
	questionPhase: session.questionPhase,
	answerRevealed: session.answerRevealed,
	resultsShown: session.resultsShown,
	updatedAt: session.updatedAt,
	qa: { open: false, slot: false, perMinute: 5 },
});

/** As the API does on every change: moves updatedAt forward. */
const later = (iso: string, milliseconds = 1000) => new Date(Date.parse(iso) + milliseconds).toISOString();

let wrapper: VueWrapper | undefined;

type Server = {
	signedIn: boolean
	questions: McqFixture[]
	session: SessionFixture
	/** What `GET …/pins` answers with now; a function replies (or throws) itself. */
	pins: PinFixture[] | (() => Promise<unknown>)
};

/** The fake API behind axios: the question routes, the session routes and the session's pins. */
function serve(axios: Axios, server: Server) {
	axios.get.mockImplementation(async (url: string) => {
		if (url === "/api/auth/me") {
			if (!server.signedIn) {
				throw httpError(401, { error: "You are not signed in." }, url);
			}
			return { status: 200, data: { user: instructor } };
		}
		if (url === "/api/collections") {
			return { status: 200, data: { collections: [week3, week2], hasMore: false } };
		}
		if (url === QUESTIONS) {
			return { status: 200, data: { questions: server.questions } };
		}
		const single = /^\/api\/collections\/[^/]+\/questions\/([^/]+)$/.exec(url);
		if (single) {
			const found = server.questions.find((question) => question.id === decodeURIComponent(single[1]));
			if (!found) {
				throw httpError(404, { error: "Question not found." }, url);
			}
			return { status: 200, data: { question: found } };
		}
		if (url === COLLECTION) {
			return { status: 200, data: { collection: week3 } };
		}
		if (url === SESSION) {
			return { status: 200, data: { session: { ...server.session } } };
		}
		if (url === PINS) {
			if (typeof server.pins === "function") {
				return server.pins();
			}
			return { status: 200, data: { pins: server.pins.map((pin) => ({ ...pin })) } };
		}
		if (url === `${SESSION}/qa`) {
			return { status: 200, data: { questions: [] } };
		}
		if (/^\/api\/sessions\//.test(url)) {
			throw httpError(404, { error: "Session not found." }, url);
		}
		throw httpError(404, { error: "Collection not found." }, url);
	});
	axios.put.mockImplementation(async (url: string, body: { questionId: string | null }) => {
		if (url === CURRENT) {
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
	axios.post.mockImplementation(async (url: string, body: unknown) => {
		// Closing keeps the question on screen, closed (ADR-011).
		if (url === CLOSE) {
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
		throw httpError(404, { error: "Not found." }, url);
	});
}

async function boot(path: string, overrides: Partial<Server> = {}) {
	vi.resetModules();
	const axios = (await import("axios")).default as unknown as Axios;
	const server: Server = { signedIn: true, questions: [q1, q2, q3], session: liveSession(), pins: [], ...overrides };
	realtime.server.states.set(server.session.id, stateOf(server.session));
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
	for (let round = 0; round < 8; round++) {
		await flushPromises();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

// Accessibility-tree style queries.

function accessibleName(element: Element): string {
	const labelledBy = element.getAttribute("aria-labelledby");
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
	const ariaLabel = element.getAttribute("aria-label")?.trim();
	if (ariaLabel) {
		return ariaLabel;
	}
	if (element.id) {
		const label = [...document.querySelectorAll("label")]
			.filter((candidate) => candidate.htmlFor === element.id)
			.map((candidate) => candidate.textContent?.trim() ?? "")
			.find(Boolean);
		if (label) {
			return label;
		}
	}
	const wrapping = element.closest("label")?.textContent?.trim();
	if (wrapping) {
		return wrapping;
	}
	if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
		return "";
	}
	return element.textContent?.replace(/\s+/g, " ").trim() ?? "";
}

function isHidden(element: Element): boolean {
	for (let node: Element | null = element; node; node = node.parentElement) {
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

/** The text of what aria-describedby points to, leaving out anything hidden. */
function description(element: Element): string {
	return (element.getAttribute("aria-describedby") ?? "")
		.split(/\s+/)
		.filter(Boolean)
		.map((id) => document.getElementById(id))
		.filter((node): node is HTMLElement => node !== null && !isHidden(node))
		.map((node) => node.textContent?.replace(/\s+/g, " ").trim() ?? "")
		.join(" ");
}

function controls(scope: ParentNode = document): HTMLElement[] {
	return [...scope.querySelectorAll<HTMLElement>("button, a[href], [role=button], [role=link]")].filter((element) => !isHidden(element));
}

function names(scope: ParentNode = document): string {
	return controls(scope).map((element) => JSON.stringify(accessibleName(element))).join(", ");
}

function queryControl(name: RegExp | string, scope: ParentNode = document): HTMLElement | undefined {
	return controls(scope).find((element) => (typeof name === "string" ? accessibleName(element) === name : name.test(accessibleName(element))));
}

function control(name: RegExp | string, scope: ParentNode = document): HTMLElement {
	const found = queryControl(name, scope);
	if (!found) {
		throw new Error(`no control named ${name}; have: ${names(scope)}`);
	}
	return found;
}

/** Disabled as a button is, or a link that leads nowhere. */
function isDisabled(element: HTMLElement): boolean {
	return (
		element.hasAttribute("disabled")
		|| element.getAttribute("aria-disabled") === "true"
		|| (element.tagName === "A" && !element.hasAttribute("href"))
	);
}

function fields(scope: ParentNode = document): HTMLElement[] {
	return [...scope.querySelectorAll<HTMLElement>("input:not([type=hidden]), textarea, select")].filter(
		(element) => !isHidden(element) && !element.classList.contains("v-textarea__sizer") && element.tabIndex >= 0,
	);
}

function queryField(name: RegExp): HTMLInputElement | HTMLTextAreaElement | undefined {
	return fields().find((element) => name.test(accessibleName(element))) as HTMLInputElement | HTMLTextAreaElement | undefined;
}

function field(name: RegExp): HTMLInputElement | HTMLTextAreaElement {
	const found = queryField(name);
	if (!found) {
		throw new Error(`no field named ${name}; have: ${fields().map((element) => JSON.stringify(accessibleName(element))).join(", ")}`);
	}
	return found;
}

async function press(name: RegExp | string, scope: ParentNode = document) {
	control(name, scope).click();
	await settle();
}

async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
	element.value = value;
	element.dispatchEvent(new Event("input", { bubbles: true }));
	await settle();
}

function openDialogs(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("[role=dialog], [role=alertdialog]")].filter((element) => !isHidden(element));
}

function theDialog(): HTMLElement {
	const open = openDialogs();
	expect(open, "exactly one open dialog").toHaveLength(1);
	return open[0];
}

function inLiveRegion(element: Element | null, roles: string[]): boolean {
	for (let node = element; node; node = node.parentElement) {
		const role = node.getAttribute("role");
		const live = node.getAttribute("aria-live");
		if ((role && roles.includes(role)) || (live && live !== "off" && roles.includes(live === "assertive" ? "alert" : "status"))) {
			return true;
		}
	}
	return false;
}

function innermost(text: string | RegExp, scope: ParentNode = document.body): Element | null {
	const has = (element: Element) => (typeof text === "string" ? element.textContent?.includes(text) : text.test(element.textContent ?? "")) ?? false;
	const all = [...scope.querySelectorAll("*")].filter((element) => has(element) && !isHidden(element));
	return all.find((element) => ![...element.children].some(has)) ?? null;
}

function expectAlert(message: string) {
	const shown = innermost(message);
	expect(shown, `"${message}" is shown`).not.toBeNull();
	expect(inLiveRegion(shown, ["alert"]), `"${message}" is in an alert`).toBe(true);
}

function textOf(element: Element): string {
	return element.textContent?.replace(/\s+/g, " ") ?? "";
}

function expectAllMatch(text: string, patterns: RegExp[], what: string) {
	for (const pattern of patterns) {
		expect(text, `${what} matches ${pattern}`).toMatch(pattern);
	}
}

/** The innermost visible list item holding the question's prompt. */
function itemFor(question: McqFixture): HTMLElement {
	const items = [...document.querySelectorAll<HTMLElement>("li")].filter(
		(item) => !isHidden(item) && item.textContent?.includes(question.prompt),
	);
	const found = items.find((item) => ![...item.querySelectorAll("li")].some((inner) => inner.textContent?.includes(question.prompt)));
	if (!found) {
		throw new Error(`no list item for "${question.prompt}"`);
	}
	return found;
}

/** The session page's "Open" button for the nth question: named for it by its number or its prompt. */
function openButton(number: number, question: McqFixture): HTMLElement {
	const found = queryOpenButton(number, question);
	if (!found) {
		throw new Error(`no Open button for question ${number}; have: ${names()}`);
	}
	return found;
}

function queryOpenButton(number: number, question: McqFixture): HTMLElement | undefined {
	return controls().find((element) => {
		const name = accessibleName(element);
		return /^Open\b/i.test(name) && !/^Open now/i.test(name) && (new RegExp(`question ${number}\\b`, "i").test(name) || name.includes(question.prompt));
	});
}

/** Whether the text is on screen for everyone: shown, and not only to screen readers. */
function shownAsText(text: string, scope: ParentNode): boolean {
	const element = innermost(text, scope);
	if (!element) {
		return false;
	}
	return element.closest(".d-sr-only, .v-sr-only, .sr-only") === null;
}

async function editorReady() {
	await vi.waitFor(() => expect(queryField(/^question$/i)).toBeDefined(), { timeout: 5000 });
	await vi.waitFor(() => expect(queryField(/option 1/i)).toBeDefined(), { timeout: 5000 });
	await settle();
}

async function submit() {
	const button = document.querySelector<HTMLButtonElement>("form button[type=submit]");
	expect(button, "the editor has a submit button").not.toBeNull();
	button!.click();
	await settle();
}

const pinsRequests = (axios: Axios) => axios.get.mock.calls.filter(([url]) => url === PINS).length;

beforeEach(() => {
	document.body.innerHTML = "";
	realtime.server.reset();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("criterion 9: the list locks a question only while it is on screen in a live session", () => {
	test("an answered question that is not in use has a working Edit link and Delete, and no lock", async () => {
		const answered = { ...q1, hasResponses: true, inUse: false };
		const { router } = await boot(listPath, { questions: [answered, q2, q3] });
		const item = itemFor(answered);

		const edit = control("Edit question 1", item);
		const remove = control("Delete question 1", item);
		expect(isDisabled(edit), "Edit is not disabled").toBe(false);
		expect(isDisabled(remove), "Delete is not disabled").toBe(false);
		expect(textOf(item)).not.toMatch(/can no longer be edited|cannot be edited/i);
		expect(textOf(item)).not.toMatch(/live session/i);

		await press("Edit question 1", item);
		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(editPath(answered.id)), { timeout: 5000 });
		await editorReady();
		expect(field(/^question$/i).value).toBe(answered.prompt);
	});

	test("a question in use cannot be edited or deleted, and a note tied to both says it is in a live session and how to unlock it", async () => {
		const inUse = { ...q2, inUse: true };
		await boot(listPath, { questions: [q1, inUse, q3] });
		const item = itemFor(inUse);

		const edit = control("Edit question 2", item);
		const remove = control("Delete question 2", item);
		expect(isDisabled(edit), "Edit is disabled").toBe(true);
		expect(isDisabled(remove), "Delete is disabled").toBe(true);
		expectAllMatch(textOf(item), IN_USE_NOTE, "the question's note");
		expectAllMatch(description(edit), IN_USE_NOTE, "Edit's description");
		expectAllMatch(description(remove), IN_USE_NOTE, "Delete's description");
		expect(textOf(item)).not.toMatch(/have answered/i);
		expect(isDisabled(control("Move question 2 up", item))).toBe(false);
		expect(isDisabled(control("Move question 2 down", item))).toBe(false);

		for (const [number, question] of [[1, q1], [3, q3]] as const) {
			expect(isDisabled(control(`Edit question ${number}`, itemFor(question)))).toBe(false);
			expect(textOf(itemFor(question))).not.toMatch(/live session/i);
		}
	});

	test("a question in use that also has responses gives the in-use note, not the old answered one", async () => {
		const both = { ...q1, inUse: true, hasResponses: true };
		await boot(listPath, { questions: [both, q2] });
		const item = itemFor(both);

		expect(isDisabled(control("Edit question 1", item))).toBe(true);
		expect(isDisabled(control("Delete question 1", item))).toBe(true);
		expectAllMatch(textOf(item), IN_USE_NOTE, "the question's note");
		expect(textOf(item)).not.toMatch(/have answered/i);
	});
});

describe("criterion 9: the editor locks a question only while it is in use", () => {
	test("an answered question that is not in use loads into the form and saves", async () => {
		const answered = { ...q2, hasResponses: true, inUse: false };
		const { axios, router } = await boot(editPath(answered.id), { questions: [q1, answered, q3] });
		await editorReady();
		expect(field(/^question$/i).value).toBe(answered.prompt);

		await type(field(/^question$/i), "Which are prime numbers?");
		axios.put.mockResolvedValueOnce({ status: 200, data: { question: { ...answered, prompt: "Which are prime numbers?" } } });
		await submit();

		expect(axios.put).toHaveBeenCalledTimes(1);
		const [url, body] = axios.put.mock.calls[0];
		expect(url).toBe(questionUrl(answered.id));
		expect(body).toMatchObject({ type: "io.github.m-messer.engageed.mcq", prompt: "Which are prime numbers?" });
		await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(listPath), { timeout: 5000 });
	});

	test("a question in use shows no form, says it is in a live session and how to unlock it, with a way back", async () => {
		const inUse = { ...q1, inUse: true };
		const { axios } = await boot(editPath(inUse.id), { questions: [inUse, q2, q3] });
		await settle();

		expect(queryField(/^question$/i), "no prompt field").toBeUndefined();
		expect(queryControl(/^Save changes$/i), "no Save changes").toBeUndefined();
		const main = document.querySelector("main") ?? document.body;
		expectAllMatch(textOf(main), IN_USE_NOTE, "the editor's note");
		expect(textOf(main)).not.toMatch(/have answered/i);
		expect(queryControl(/back/i), "a way back to the collection").toBeDefined();
		expect(axios.put).not.toHaveBeenCalled();
	});

	test("a 409 because it was opened in a session meanwhile is shown, and the edits stay", async () => {
		const answered = { ...q1, hasResponses: true, inUse: false };
		const { axios, router } = await boot(editPath(answered.id), { questions: [answered, q2, q3] });
		await editorReady();

		await type(field(/^question$/i), "Edited");
		axios.put.mockRejectedValueOnce(httpError(409, { error: OPEN_NO_EDIT }, questionUrl(answered.id)));
		await submit();

		expectAlert(OPEN_NO_EDIT);
		expect(field(/^question$/i).value).toBe("Edited");
		expect(router.currentRoute.value.path).toBe(editPath(answered.id));
	});
});

describe("criterion 9: deleting a question", () => {
	test("with responses: the confirmation says past sessions' results are kept, and confirming deletes it from the list", async () => {
		const answered = { ...q2, hasResponses: true };
		const { axios } = await boot(listPath, { questions: [q1, answered, q3] });
		axios.delete.mockResolvedValueOnce({ status: 204, data: "" });

		await press("Delete question 2", itemFor(answered));
		const dialog = theDialog();
		expect(textOf(dialog)).toContain(answered.prompt);
		expectAllMatch(textOf(dialog), RESULTS_KEPT, "the confirmation");
		expect(axios.delete).not.toHaveBeenCalled();

		await press(/^delete$/i, dialog);
		expect(axios.delete).toHaveBeenCalledTimes(1);
		const [url, config] = axios.delete.mock.calls[0];
		expect(url).toBe(questionUrl(answered.id));
		expect(config?.data).toEqual({});
		expect(textOf(document.body)).not.toContain(answered.prompt);
		const announced = [...document.querySelectorAll("[role=status], [aria-live=polite]")].find((element) => /deleted/i.test(element.textContent ?? ""));
		expect(announced, "the deletion is announced").toBeDefined();
	});

	test("without responses: the existing confirmation stays, saying nothing about results", async () => {
		await boot(listPath);

		await press("Delete question 1", itemFor(q1));
		const text = textOf(theDialog());
		expect(text).toContain(q1.prompt);
		expect(text).toMatch(/cannot be undone/i);
		expect(text).not.toMatch(/results/i);
	});

	test("a 409 because it was opened in a session meanwhile shows the API's message and reloads the list, which shows it in use", async () => {
		const { axios, server } = await boot(listPath);
		expect(textOf(itemFor(q1))).not.toMatch(/live session/i);
		axios.delete.mockRejectedValueOnce(httpError(409, { error: OPEN_NO_DELETE }, questionUrl(q1.id)));

		await press("Delete question 1", itemFor(q1));
		server.questions = [{ ...q1, inUse: true }, q2, q3];
		await press(/^delete$/i, theDialog());

		expectAlert(OPEN_NO_DELETE);
		const item = itemFor(q1);
		expectAllMatch(textOf(item), IN_USE_NOTE, "the reloaded question's note");
		expect(isDisabled(control("Delete question 1", item))).toBe(true);
		expect(isDisabled(control("Edit question 1", item))).toBe(true);
	});
});

describe("criterion 9: the session page says what a reopen shows for an edited question", () => {
	test("loads the session's pins and, beside each edited question, says in text tied to its Open button whether a reopen shows the edit", async () => {
		const { axios } = await boot(sessionPath, {
			pins: [
				{ questionId: q1.id, editedSincePinned: true, answeredInSession: false },
				{ questionId: q2.id, editedSincePinned: true, answeredInSession: true },
				{ questionId: q3.id, editedSincePinned: false, answeredInSession: true },
			],
		});

		expect(pinsRequests(axios), "GET …/pins").toBeGreaterThan(0);
		expect(axios.get).toHaveBeenCalledWith(PINS, expect.anything());

		expect(shownAsText(REOPEN_SHOWS_EDIT, itemFor(q1)), "question 1 says a reopen shows the edit").toBe(true);
		expect(description(openButton(1, q1))).toContain(REOPEN_SHOWS_EDIT);
		expect(textOf(itemFor(q1))).not.toContain(SHOWS_NEXT_SESSION);

		expect(shownAsText(SHOWS_NEXT_SESSION, itemFor(q2)), "question 2 says the edit shows from the next session").toBe(true);
		expect(description(openButton(2, q2))).toContain(SHOWS_NEXT_SESSION);
		expect(textOf(itemFor(q2))).not.toContain(REOPEN_SHOWS_EDIT);

		expect(textOf(itemFor(q3))).not.toContain(REOPEN_SHOWS_EDIT);
		expect(textOf(itemFor(q3))).not.toContain(SHOWS_NEXT_SESSION);
		expect(description(openButton(3, q3))).not.toMatch(/edited/i);
	});

	test("refreshes the pins after opening and after taking a question off screen", async () => {
		const { axios, server } = await boot(sessionPath, {
			pins: [{ questionId: q1.id, editedSincePinned: false, answeredInSession: false }],
		});
		const afterLoad = pinsRequests(axios);
		expect(afterLoad, "the pins load with the page").toBeGreaterThan(0);
		expect(textOf(itemFor(q1))).not.toContain(REOPEN_SHOWS_EDIT);

		// Question 1 was edited in another tab.
		server.pins = [{ questionId: q1.id, editedSincePinned: true, answeredInSession: false }];

		openButton(2, q2).click();
		await settle();
		const afterOpen = pinsRequests(axios);
		expect(afterOpen, "the pins are fetched again after opening").toBeGreaterThan(afterLoad);
		expect(description(openButton(1, q1))).toContain(REOPEN_SHOWS_EDIT);

		// Opening question 1 moves its pin to the edited version.
		server.pins = [
			{ questionId: q1.id, editedSincePinned: false, answeredInSession: false },
			{ questionId: q2.id, editedSincePinned: false, answeredInSession: false },
		];
		openButton(1, q1).click();
		await settle();
		// Closing keeps it on screen (ADR-011); clearing takes it off, as closing used to.
		await press(/^Close question$/i);
		await press(/^Clear question$/i);
		expect(pinsRequests(axios), "the pins are fetched again after clearing").toBeGreaterThan(afterOpen + 1);
		expect(description(openButton(1, q1))).not.toContain(REOPEN_SHOWS_EDIT);
		expect(textOf(itemFor(q1))).not.toContain(REOPEN_SHOWS_EDIT);
	});

	test("a failed pins request leaves the session page working, without the notes", async () => {
		await boot(sessionPath, {
			pins: async () => {
				throw httpError(500, { error: "Something went wrong on our side." }, PINS);
			},
		});

		expect(textOf(document.body)).not.toContain("Session not found.");
		for (const [number, question] of [[1, q1], [2, q2], [3, q3]] as const) {
			expect(openButton(number, question)).toBeDefined();
		}
		expect(textOf(document.body)).not.toContain(REOPEN_SHOWS_EDIT);
		expect(textOf(document.body)).not.toContain(SHOWS_NEXT_SESSION);
	});
});
