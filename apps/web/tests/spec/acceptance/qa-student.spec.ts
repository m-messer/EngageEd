import {
	askQaQuestionRequestSchema,
	type OwnQaQuestion,
	QA_CLOSED,
	QA_QUESTION_MAX_LENGTH,
	QA_QUESTION_NOT_FOUND,
	QA_SESSION_FULL,
	studentQuestionEnvelopeSchema,
	type StudentQuestionEnvelope as StudentQuestion,
	tooManyQaQuestions,
	withdrawQaQuestionRequestSchema,
} from "@engageed/shared";
import { QA_TYPE } from "@engageed/plugin-qa/descriptor";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { uuid, week3 } from "../../questionFixtures";
import { deferred, httpError } from "../../utils";

// Acceptance tests for F18 "Q&A, audience questions", slice web-student:
// criteria 2, 3, 5 and 6 as a student meets them in the browser, and 9 and 10
// for the student's page, written from the acceptance criteria and
// packages/shared/src/qa.ts before any implementation. As in
// responses-student.spec.ts, each test boots the whole app (App.vue, the real
// router, the real join page) on fresh modules, and only the two network
// boundaries are faked: axios (vitest.setup.ts), with the app's response
// interceptors run on every failed request, and the `socket.io-client`
// package, whose `io()` returns a fake socket driven by a fake server below.
// The page must use the contract: the `qa` of `session:state` and of `me`,
// `GET`, `POST` and `DELETE /api/participants/me/qa`, and the sentences the
// API answers with. Controls are found by role and accessible name, as
// assistive technology would find them, so the tests say nothing of how the
// panel is built.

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

/**
 * A fake Socket.IO server and client, as in student-join.spec.ts, kept to
 * what a student uses: sockets connect asynchronously, buffer emits until
 * connected, lose their rooms when the connection drops, and answer
 * `student:watch` with the contract's ack for the participant cookie's session.
 */
const realtime = vi.hoisted(() => {
	type Handler = (...args: any[]) => void;
	type FakeState = {
		sessionId: string
		status: string
		currentQuestionId: string | null
		questionPhase: "open" | "closed" | null
		answerRevealed: boolean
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
		/** How many `student:watch` events were received. */
		studentWatches: 0,
		/** Every `session:watch` payload received: a student must never send one. */
		watches: [] as unknown[],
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
				server.watches.push(args[0]);
				setTimeout(() => ack?.({ ok: false, error: "Session not found." }), 0);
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

type QaState = { open: boolean; slot: boolean; perMinute: number };

type State = {
	sessionId: string
	status: "live" | "ended"
	currentQuestionId: string | null
	questionPhase: "open" | "closed" | null
	answerRevealed: boolean
	updatedAt: string
	qa: QaState
};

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
const SESSION_ID = "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35";
const PARTICIPANT_ID = "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const ME = "/api/participants/me";
const ME_QUESTION = "/api/participants/me/question";
const ME_RESPONSE = "/api/participants/me/response";
const ME_QA = "/api/participants/me/qa";
const NOT_JOINED = "You have not joined a session.";
const STARTED = "2026-11-19T10:00:00.000Z";

// The names and sentences of this slice.
const PANEL_HEADING = "Ask a question";
const LIST_HEADING = "Your questions";
const FIELD_LABEL = "Your question";
const ASK = "Ask";
const WITHDRAW = "Withdraw";
const SEND_ANSWER = "Send answer";
const EMPTY_MESSAGE = "You must enter your question.";
const TOO_LONG_MESSAGE = `Your question must be at most ${QA_QUESTION_MAX_LENGTH} characters long.`;

const QA_OFF: QaState = { open: false, slot: false, perMinute: 5 };
const QA_ON: QaState = { open: true, slot: false, perMinute: 5 };
const SLOT_OPEN: QaState = { open: true, slot: true, perMinute: 5 };

/** As the API does on every change: moves updatedAt forward. */
const later = (iso: string, ms = 1000) => new Date(Date.parse(iso) + ms).toISOString();

/** A multiple-choice question as a student sees it, checked against the contract. */
const mcq: StudentQuestion = studentQuestionEnvelopeSchema.parse({
	id: uuid(1001),
	type: "io.github.m-messer.engageed.mcq",
	prompt: "Which city is the capital of France?",
	content: { allowMultiple: false, options: [{ id: uuid(2001), text: "Paris" }, { id: uuid(2002), text: "Lyon" }] },
});

/** The bundled Q&A slot as `/me/question` gives it: content `{}`. */
const slot: StudentQuestion = studentQuestionEnvelopeSchema.parse({
	id: uuid(1002),
	type: QA_TYPE,
	prompt: "What would you like to ask about **week three**?",
	content: {},
});

/**
 * A Q&A slot of a type this app has never heard of. The page decides from
 * `qa.slot`, never from the type, so it still shows the prompt and the panel.
 */
const unknownSlot: StudentQuestion = studentQuestionEnvelopeSchema.parse({
	id: uuid(1003),
	type: "org.example.discussion",
	prompt: "Anything unclear from the lecture?",
	content: {},
});

type Server = {
	state: State
	questions: StudentQuestion[]
	/** This participant's own audience questions, oldest first. */
	own: OwnQaQuestion[]
	joined: boolean
	/** When set, the next ask fails with it instead of being stored. */
	askFailure: unknown
	/** When set, asks wait for it before they are answered. */
	askGate: Promise<unknown> | null
	/** How many questions the fake has stored, to give each its own id. */
	asked: number
};

let wrapper: VueWrapper | undefined;

/** A failed request as axios gives it, with the response's headers. */
function failure(status: number, error: string, url: string, headers: Record<string, string> = {}) {
	const rejected = httpError(status, { error }, url);
	rejected.response.headers = headers;
	return rejected;
}

/**
 * The fake API behind axios, following the contract. `me` and `me/question`
 * as in responses-student.spec.ts. `GET me/qa` answers this participant's
 * questions, oldest first. `POST me/qa` stores one (201) while Q&A is open,
 * and otherwise answers 409 QA_CLOSED; a body the schema refuses answers 400
 * with its message. `DELETE me/qa` takes `{ id }` as its body, answers 204
 * for one of this participant's questions, 404 for anything else, and 409
 * once the session has ended.
 */
function serve(axios: Axios, server: Server) {
	axios.get.mockImplementation(async (url: string) => {
		if (url === "/api/auth/me") {
			throw httpError(401, { error: "You are not signed in." }, url);
		}
		if (!server.joined && (url === ME || url === ME_QUESTION || url === ME_QA)) {
			throw httpError(401, { error: NOT_JOINED }, url);
		}
		if (url === ME) {
			return {
				status: 200,
				data: {
					participant: { id: PARTICIPANT_ID, displayName: "Sam" },
					session: { ...server.state, joinCode: CODE, collectionTitle: week3.title },
				},
			};
		}
		if (url === ME_QUESTION) {
			const id = server.state.status === "live" ? server.state.currentQuestionId : null;
			const question = server.questions.find((candidate) => candidate.id === id) ?? null;
			return { status: 200, data: {
				question,
				phase: question === null ? null : (server.state.questionPhase ?? "open"),
				answer: null,
				feedback: null,
			} };
		}
		if (url === ME_QA) {
			return { status: 200, data: { questions: server.own.map((question) => ({ ...question })) } };
		}
		throw httpError(404, { error: "Not found." }, url);
	});

	axios.post.mockImplementation(async (url: string, body: unknown) => {
		if (url !== ME_QA) {
			throw httpError(404, { error: "Not found." }, url);
		}
		if (server.askGate) {
			await server.askGate;
		}
		if (!server.joined) {
			throw httpError(401, { error: NOT_JOINED }, url);
		}
		const parsed = askQaQuestionRequestSchema.safeParse(body);
		if (!parsed.success) {
			throw httpError(400, { error: parsed.error.issues[0]?.message ?? "Invalid request." }, url);
		}
		if (server.askFailure) {
			const next = server.askFailure;
			server.askFailure = null;
			throw next;
		}
		if (server.state.status !== "live" || !server.state.qa.open) {
			throw httpError(409, { error: QA_CLOSED }, url);
		}
		server.asked += 1;
		const question: OwnQaQuestion = { id: uuid(5000 + server.asked), text: parsed.data.text, askedAt: later(STARTED, server.asked * 1000) };
		server.own.push(question);
		return { status: 201, data: { question: { ...question } } };
	});

	axios.delete.mockImplementation(async (url: string, config?: { data?: unknown }) => {
		if (url !== ME_QA) {
			throw httpError(404, { error: "Not found." }, url);
		}
		if (!server.joined) {
			throw httpError(401, { error: NOT_JOINED }, url);
		}
		const parsed = withdrawQaQuestionRequestSchema.safeParse(config?.data);
		if (!parsed.success) {
			throw httpError(400, { error: parsed.error.issues[0]?.message ?? "Invalid request." }, url);
		}
		if (server.state.status !== "live") {
			throw httpError(409, { error: QA_CLOSED }, url);
		}
		const index = server.own.findIndex((question) => question.id === parsed.data.id);
		if (index === -1) {
			throw httpError(404, { error: QA_QUESTION_NOT_FOUND }, url);
		}
		server.own.splice(index, 1);
		return { status: 204, data: "" };
	});

	axios.put.mockImplementation(async (url: string) => {
		throw httpError(url === ME_RESPONSE ? 400 : 404, { error: "Not expected in these tests." }, url);
	});
}

/** Runs the response interceptors the app registered on every failed request, as axios does. */
function runInterceptors(axios: Axios) {
	const onRejected = () =>
		axios.interceptors.response.use.mock.calls
			.map((call) => call[1] as ((error: unknown) => unknown) | undefined)
			.filter((handler): handler is (error: unknown) => unknown => typeof handler === "function");
	for (const method of ["get", "post", "put", "delete"] as const) {
		const implementation = axios[method].getMockImplementation() as Handler | undefined;
		if (!implementation) {
			continue;
		}
		axios[method].mockImplementation(async (...args: unknown[]) => {
			try {
				return await implementation(...args);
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

function newServer(overrides: Partial<Server> = {}, stateOverrides: Partial<State> = {}): Server {
	return {
		state: {
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: null,
			questionPhase: null,
			answerRevealed: false,
			updatedAt: STARTED,
			qa: QA_OFF,
			...stateOverrides,
		},
		questions: [mcq, slot, unknownSlot],
		own: [],
		joined: true,
		askFailure: null,
		askGate: null,
		asked: 0,
		...overrides,
	};
}

/** Boots the app at the session's join link for a browser that has already joined it. */
async function boot(server: Server = newServer()) {
	vi.resetModules();
	const axios = (await import("axios")).default as unknown as Axios;
	axios.get.mockReset();
	axios.put.mockReset();
	axios.post.mockReset();
	axios.delete.mockReset();
	realtime.server.states.set(SESSION_ID, { ...server.state });
	realtime.server.participantOf = server.joined ? SESSION_ID : null;
	serve(axios, server);
	runInterceptors(axios);
	const { createVuetify } = await import("vuetify");
	const components = await import("vuetify/components");
	const directives = await import("vuetify/directives");
	const router = (await import("../../../src/router")).default;
	const App = (await import("../../../src/App.vue")).default;

	await router.push(`/join/${CODE}`);
	wrapper = mount(App, {
		global: { plugins: [createVuetify({ components, directives }), router] },
		attachTo: document.body,
	});
	await router.isReady();
	await settle();
	await vi.waitFor(() => expect(realtime.server.studentWatches, "the page watches the session").toBeGreaterThan(0));
	await settle();
	return { axios, router, server };
}

/** Unmounts the app and boots it again on the same fake API: a page reload. */
async function reload(server: Server) {
	wrapper?.unmount();
	wrapper = undefined;
	document.body.innerHTML = "";
	realtime.server.sockets.length = 0;
	return boot(server);
}

/** The instructor changes the session: the API moves updatedAt on and pushes the new state. */
async function change(server: Server, changes: Partial<Omit<State, "sessionId" | "updatedAt">>) {
	server.state = { ...server.state, ...changes, updatedAt: later(server.state.updatedAt) };
	realtime.server.push({ ...server.state });
	await settle();
}

async function settle() {
	for (let round = 0; round < 8; round++) {
		await flushPromises();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

// Text and accessibility-tree queries, written without regular expressions.

/** The text with every run of white space made one space, and trimmed. */
function squash(text: string | null | undefined): string {
	return [...(text ?? "")]
		.map((character) => (character.trim() === "" ? " " : character))
		.join("")
		.split(" ")
		.filter((word) => word !== "")
		.join(" ");
}

function idsIn(attribute: string | null): string[] {
	return squash(attribute).split(" ").filter((id) => id !== "");
}

function accessibleName(element: Element): string {
	const labelledBy = idsIn(element.getAttribute("aria-labelledby"));
	if (labelledBy.length > 0) {
		const text = squash(labelledBy.map((id) => document.getElementById(id)?.textContent ?? "").join(" "));
		if (text) {
			return text;
		}
	}
	const ariaLabel = squash(element.getAttribute("aria-label"));
	if (ariaLabel) {
		return ariaLabel;
	}
	if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
		return [...(element.labels ?? [])].map((label) => squash(label.textContent)).find((text) => text !== "") ?? "";
	}
	return squash(element.textContent);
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

/** What the field's aria-describedby points at, as read out. */
function description(element: Element): string {
	return idsIn(element.getAttribute("aria-describedby"))
		.map((id) => document.getElementById(id))
		.filter((node): node is HTMLElement => node !== null && !isHidden(node))
		.map((node) => squash(node.textContent))
		.join(" ");
}

function controls(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("button, a[href], [role=button], [role=link]")].filter((element) => !isHidden(element));
}

function names(): string {
	return controls().map((element) => JSON.stringify(accessibleName(element))).join(", ");
}

function queryControl(name: string): HTMLElement | undefined {
	return controls().find((element) => accessibleName(element) === name);
}

function control(name: string): HTMLElement {
	const found = queryControl(name);
	if (!found) {
		throw new Error(`no control named "${name}"; have: ${names()}`);
	}
	return found;
}

/** The Withdraw buttons, in the order they are on the page. */
function withdrawButtons(): HTMLElement[] {
	return controls().filter((element) => accessibleName(element).startsWith(WITHDRAW));
}

/** The Withdraw button of the question with that text. */
function withdrawButton(text: string): HTMLElement {
	const found = withdrawButtons().find((element) => accessibleName(element).includes(text));
	if (!found) {
		throw new Error(`no Withdraw button naming "${text}"; have: ${names()}`);
	}
	return found;
}

function fields(): HTMLInputElement[] {
	return [...document.querySelectorAll<HTMLInputElement>("input:not([type=hidden]), textarea")].filter(
		(element) => !isHidden(element) && element.tabIndex >= 0,
	);
}

function queryAskField(): HTMLInputElement | undefined {
	return fields().find((element) => accessibleName(element) === FIELD_LABEL);
}

function askField(): HTMLInputElement {
	const found = queryAskField();
	if (!found) {
		throw new Error(`no field labelled "${FIELD_LABEL}"; have: ${fields().map((element) => JSON.stringify(accessibleName(element))).join(", ")}`);
	}
	return found;
}

function headings(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6, [role=heading]")].filter((element) => !isHidden(element));
}

function queryHeading(name: string): HTMLElement | undefined {
	return headings().find((element) => accessibleName(element) === name);
}

function heading(name: string): HTMLElement {
	const found = queryHeading(name);
	if (!found) {
		throw new Error(`no heading "${name}"; have: ${headings().map((element) => JSON.stringify(accessibleName(element))).join(", ")}`);
	}
	return found;
}

async function type(element: HTMLInputElement, value: string) {
	element.value = value;
	element.dispatchEvent(new Event("input", { bubbles: true }));
	await settle();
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

/** The deepest visible element whose text holds `text`. */
function innermost(text: string): Element | null {
	const holds = (element: Element) => squash(element.textContent).includes(text);
	const all = [...document.body.querySelectorAll("*")].filter((element) => holds(element) && !isHidden(element));
	return all.find((element) => ![...element.children].some(holds)) ?? null;
}

/** A visible element whose whole text is exactly `text`. */
function exactly(text: string): Element | undefined {
	return [...document.body.querySelectorAll("*")].find((element) => !isHidden(element) && element.textContent?.trim() === text);
}

function mainText(): string {
	return squash((document.querySelector("main") ?? document.body).textContent);
}

/** The text of every polite live region on the page: what a screen reader would read out when it changes. */
function politeTexts(): string[] {
	return [...document.querySelectorAll("[role=status], [aria-live=polite]")]
		.filter((element) => !isHidden(element))
		.map((element) => squash(element.textContent))
		.filter((text) => text !== "");
}

/** Something new was said in a polite live region since `before`. */
function expectNewPoliteAnnouncement(before: string[], why: string) {
	const added = politeTexts().filter((text) => !before.includes(text));
	expect(added, why).not.toEqual([]);
}

/**
 * The message is shown and announced: either in an alert, or tied to the
 * field by aria-describedby with the field marked invalid.
 */
function expectFieldError(message: string) {
	const shown = innermost(message);
	expect(shown, `"${message}" is shown`).not.toBeNull();
	const field = askField();
	const tiedToField = description(field).includes(message) && field.getAttribute("aria-invalid") === "true";
	expect(inLiveRegion(shown, ["alert"]) || tiedToField, `"${message}" is in an alert, or describes the invalid field`).toBe(true);
}

/** Whether a control is disabled, natively or for assistive technology. */
function isDisabled(element: HTMLElement): boolean {
	return (element as HTMLButtonElement).disabled === true || element.getAttribute("aria-disabled") === "true";
}

/** Whether `first` comes before `second` in the page. */
function precedes(first: Node, second: Node): boolean {
	return (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

const askCalls = (axios: Axios) => axios.post.mock.calls.filter(([url]) => url === ME_QA);
const withdrawCalls = (axios: Axios) => axios.delete.mock.calls.filter(([url]) => url === ME_QA);
const listCalls = (axios: Axios) => axios.get.mock.calls.filter(([url]) => url === ME_QA).length;
const meCalls = (axios: Axios) => axios.get.mock.calls.filter(([url]) => url === ME).length;
const answerCalls = (axios: Axios) => axios.put.mock.calls.filter(([url]) => url === ME_RESPONSE).length;

async function ask(text: string) {
	await type(askField(), text);
	control(ASK).click();
	await settle();
}

/** The texts of the student's questions, in the order their Withdraw buttons are on the page. */
function listedQuestions(server: Server): string[] {
	return withdrawButtons().map((button) => {
		const name = accessibleName(button);
		const match = server.own.find((question) => name.includes(question.text));
		return match?.text ?? name;
	});
}

function ownQuestion(n: number, text: string): OwnQaQuestion {
	return { id: uuid(4000 + n), text, askedAt: later(STARTED, n * 1000) };
}

/** The panel says Q&A is closed: the contract's sentence, shown. */
function expectClosedNote() {
	expect(innermost(QA_CLOSED), "a note that questions are closed").not.toBeNull();
}

beforeEach(() => {
	document.body.innerHTML = "";
	realtime.server.reset();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("criterion 2: where the Q&A panel shows", () => {
	test("while Q&A is open and nothing is on screen, the panel shows with the waiting view, and it reads the student's questions", async () => {
		const { axios } = await boot(newServer({}, { qa: QA_ON }));

		expect(mainText()).toContain("in as Sam");
		expect(mainText()).toContain("wait");
		heading(PANEL_HEADING);
		expect(askField()).toBeDefined();
		expect(control(ASK).tagName).toBe("BUTTON");
		expect(listCalls(axios), "the student's own questions are read from GET /api/participants/me/qa").toBeGreaterThan(0);
	});

	test("with Q&A off and nothing asked there is no panel; it follows session:state pushes on and off without a reload", async () => {
		const { axios, server } = await boot();
		const mesBefore = meCalls(axios);

		expect(queryHeading(PANEL_HEADING), "no panel while Q&A is off").toBeUndefined();
		expect(queryAskField()).toBeUndefined();

		await change(server, { qa: QA_ON });
		heading(PANEL_HEADING);
		expect(askField()).toBeDefined();

		await change(server, { qa: QA_OFF });
		expect(queryAskField(), "the field goes when Q&A is switched off").toBeUndefined();
		expect(queryHeading(PANEL_HEADING), "with nothing asked the panel goes").toBeUndefined();
		expect(meCalls(axios), "no reload").toBe(mesBefore);
	});

	test("the panel shows under an open question, and the question can still be answered", async () => {
		const { server } = await boot(newServer({}, { qa: QA_ON }));

		await change(server, { currentQuestionId: mcq.id, questionPhase: "open" });

		const prompt = innermost(mcq.prompt);
		expect(prompt, "the question's prompt is shown").not.toBeNull();
		expect(control(SEND_ANSWER)).toBeDefined();
		const panel = heading(PANEL_HEADING);
		expect(precedes(prompt!, panel), "the panel is under the question").toBe(true);
		expect(askField()).toBeDefined();
	});

	test("the panel stays under a closed question while Q&A is open", async () => {
		const { server } = await boot(newServer({}, { qa: QA_ON }));
		await change(server, { currentQuestionId: mcq.id, questionPhase: "open" });

		await change(server, { questionPhase: "closed" });

		const prompt = innermost(mcq.prompt);
		expect(prompt, "the closed question stays").not.toBeNull();
		const panel = heading(PANEL_HEADING);
		expect(precedes(prompt!, panel), "the panel is under the question").toBe(true);
		expect(askField()).toBeDefined();
	});

	test("with Q&A off, a student who has asked still sees their questions and a note that questions are closed, with no field", async () => {
		const own = [ownQuestion(1, "What is a monad?"), ownQuestion(2, "Will this be examined?")];
		const { server } = await boot(newServer({ own }));

		heading(LIST_HEADING);
		expect(listedQuestions(server)).toEqual(["What is a monad?", "Will this be examined?"]);
		expectClosedNote();
		expect(queryAskField(), "no field while Q&A is off").toBeUndefined();
		expect(queryControl(ASK)).toBeUndefined();
	});

	test("switched off after asking, the field goes and the list and the closed note stay", async () => {
		const { server } = await boot(newServer({}, { qa: QA_ON }));
		await ask("Why?");

		await change(server, { qa: QA_OFF });

		expect(queryAskField()).toBeUndefined();
		expect(listedQuestions(server)).toEqual(["Why?"]);
		expectClosedNote();
	});

	test("once the session ends the field goes and the student's questions stay, with no Withdraw and no note that questions are closed right now", async () => {
		const { server } = await boot(newServer({}, { qa: QA_ON }));
		await ask("Why?");

		await change(server, { status: "ended", currentQuestionId: null, questionPhase: null, qa: QA_OFF });

		expect(mainText()).toContain("ended");
		expect(queryAskField()).toBeUndefined();
		heading(LIST_HEADING);
		expect(exactly("Why?"), "the question stays").toBeDefined();
		expect(withdrawButtons(), "a withdrawal would always be refused once the session has ended").toEqual([]);
		expect(innermost(QA_CLOSED), "the session has ended, not closed its questions for now").toBeNull();
	});

	test("after a dropped connection it shows Q&A switched on meanwhile", async () => {
		const { server } = await boot();
		expect(queryAskField()).toBeUndefined();

		realtime.server.drop();
		await settle();
		server.state = { ...server.state, qa: QA_ON, updatedAt: later(server.state.updatedAt) };
		realtime.server.states.set(SESSION_ID, { ...server.state });
		realtime.server.reconnect();
		await settle();

		heading(PANEL_HEADING);
		expect(askField()).toBeDefined();
	});
});

describe("criterion 3: a Q&A slot on screen", () => {
	test("the slot's prompt renders as Markdown, with the panel and no answer to send", async () => {
		const { axios, server } = await boot();

		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: SLOT_OPEN });

		await vi.waitFor(() => expect(
			[...document.querySelectorAll("strong")].map((strong) => strong.textContent),
			"the prompt renders as Markdown",
		).toContain("week three"));
		const prompt = innermost("What would you like to ask about");
		expect(prompt).not.toBeNull();
		heading(PANEL_HEADING);
		expect(askField()).toBeDefined();
		expect(queryControl(SEND_ANSWER), "a slot takes no answers").toBeUndefined();

		await ask("Is the exam open book?");
		expect(askCalls(axios)).toHaveLength(1);
		expect(listedQuestions(server)).toEqual(["Is the exam open book?"]);
		expect(answerCalls(axios), "nothing is sent as an answer").toBe(0);
	});

	test("a slot of a type this app does not have still shows its prompt and the panel: the page goes by qa.slot", async () => {
		const { server } = await boot();

		await change(server, { currentQuestionId: unknownSlot.id, questionPhase: "open", qa: SLOT_OPEN });

		await vi.waitFor(() => expect(innermost(unknownSlot.prompt), "the slot's prompt is shown").not.toBeNull());
		heading(PANEL_HEADING);
		expect(askField()).toBeDefined();
		expect(queryControl(SEND_ANSWER)).toBeUndefined();
	});

	test("a slot shown on reload shows its prompt and the panel straight away", async () => {
		await boot(newServer({}, { currentQuestionId: slot.id, questionPhase: "open", qa: SLOT_OPEN }));

		await vi.waitFor(() => expect(innermost("What would you like to ask about")).not.toBeNull());
		heading(PANEL_HEADING);
		expect(askField()).toBeDefined();
	});
});

const SLOT_PROMPT = "What would you like to ask about";
const QUESTION_HEADING = "Question";
const SLOT_ANSWER_HINT = "Ask your questions in the Q&A panel.";
const PER_MINUTE_HINT = "You can ask 5 questions a minute.";

/** The panel's region: the section the ask field is in. */
function panelRegion(): Element {
	const region = heading(PANEL_HEADING).closest("section");
	if (!region) {
		throw new Error("the panel heading is not in a section");
	}
	return region;
}

/** No question card: no Question heading, no element of StudentQuestion, no Send answer. */
function expectNoQuestionCard() {
	expect(queryHeading(QUESTION_HEADING), "no question card").toBeUndefined();
	expect(document.querySelector("[id^='student-question-']"), "no question prompt element").toBeNull();
	expect(queryControl(SEND_ANSWER), "no Send answer").toBeUndefined();
}

describe("F18b criteria 2, 3 and 7: a Q&A slot shows the panel, not a question", () => {
	test("a slot that arrives shows the panel led by its prompt, and no question card", async () => {
		const { axios, server } = await boot();

		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: SLOT_OPEN });

		await vi.waitFor(() => expect(
			[...panelRegion().querySelectorAll("strong")].map((strong) => strong.textContent),
			"the prompt is rendered as Markdown inside the panel",
		).toContain("week three"));
		expectNoQuestionCard();
		expect(precedes(innermost(SLOT_PROMPT)!, askField()), "the prompt leads the panel").toBe(true);
		expect(panelRegion().contains(askField())).toBe(true);
		expect(innermost(PER_MINUTE_HINT), "the per-minute hint").not.toBeNull();
		expect(axios.get, "the prompt is read from the student's question").toHaveBeenCalledWith(ME_QUESTION, expect.anything());
	});

	test("the panel shows for a slot while session Q&A is switched off", async () => {
		const own = [ownQuestion(1, "What is a monad?")];
		const { server } = await boot(newServer({ own }));

		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: { open: true, slot: true, perMinute: 5 } });

		await vi.waitFor(() => expect(innermost(SLOT_PROMPT)).not.toBeNull());
		expectNoQuestionCard();
		expect(askField(), "the student may ask during a slot").toBeDefined();
		expect(innermost(PER_MINUTE_HINT)).not.toBeNull();
		expect(listedQuestions(server)).toEqual(["What is a monad?"]);
		expect(innermost(QA_CLOSED), "no closed note during a slot").toBeNull();
	});

	test("a slot on screen at reload shows the panel and no question card", async () => {
		await boot(newServer({}, { currentQuestionId: slot.id, questionPhase: "open", qa: SLOT_OPEN }));

		await vi.waitFor(() => expect(innermost(SLOT_PROMPT)).not.toBeNull());
		expectNoQuestionCard();
		expect(askField()).toBeDefined();
	});

	test("a slot of a type this app does not have still shows its prompt in the panel and says nothing cannot be shown", async () => {
		const { server } = await boot();

		await change(server, { currentQuestionId: unknownSlot.id, questionPhase: "open", qa: SLOT_OPEN });

		await vi.waitFor(() => expect(innermost(unknownSlot.prompt)).not.toBeNull());
		expectNoQuestionCard();
		expect(panelRegion().textContent).toContain(unknownSlot.prompt);
		expect(innermost("can’t be shown")).toBeNull();
	});

	test("the student asks during the slot and the question is listed", async () => {
		const { axios, server } = await boot();
		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: SLOT_OPEN });

		await ask("Is the exam open book?");

		expect(askCalls(axios)).toHaveLength(1);
		expect(listedQuestions(server)).toEqual(["Is the exam open book?"]);
	});

	test("focus moves into the panel, to the slot's prompt, when the slot arrives", async () => {
		const { server } = await boot();
		expect(document.activeElement === document.body || document.activeElement === null).toBe(true);

		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: SLOT_OPEN });

		await vi.waitFor(() => expect(innermost(SLOT_PROMPT)).not.toBeNull());
		const focused = document.activeElement;
		expect(focused, "something in the panel has focus").not.toBe(document.body);
		expect(panelRegion().contains(focused), "focus is in the panel").toBe(true);
		expect(focused, "focus is not on the field").not.toBe(askField());
		expect(squash(focused?.textContent), "focus is on the prompt or its heading").toContain(SLOT_PROMPT);
	});

	test("cleared with session Q&A off, the prompt and the field go, and the closed note and the student's list stay", async () => {
		const { server } = await boot();
		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: SLOT_OPEN });
		await ask("Is the exam open book?");

		await change(server, { currentQuestionId: null, questionPhase: null, qa: QA_OFF });

		expect(innermost(SLOT_PROMPT), "the prompt goes").toBeNull();
		expect(queryAskField()).toBeUndefined();
		expectClosedNote();
		expect(listedQuestions(server)).toEqual(["Is the exam open book?"]);
	});

	test("cleared with session Q&A on, the panel stays open and the prompt goes", async () => {
		const { server } = await boot(newServer({}, { qa: QA_ON }));
		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: { open: true, slot: true, perMinute: 5 } });
		await vi.waitFor(() => expect(innermost(SLOT_PROMPT)).not.toBeNull());

		await change(server, { currentQuestionId: null, questionPhase: null, qa: QA_ON });

		expect(innermost(SLOT_PROMPT), "the prompt goes").toBeNull();
		expect(askField()).toBeDefined();
		expect(innermost(QA_CLOSED)).toBeNull();
	});

	test("replaced by a question, with Q&A off, the question card shows and the panel says questions are closed", async () => {
		const { server } = await boot();
		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: SLOT_OPEN });
		await ask("Is the exam open book?");

		await change(server, { currentQuestionId: mcq.id, questionPhase: "open", qa: QA_OFF });

		await vi.waitFor(() => expect(innermost(mcq.prompt), "the question's prompt shows").not.toBeNull());
		heading(QUESTION_HEADING);
		expect(innermost(SLOT_PROMPT), "the slot's prompt is gone").toBeNull();
		expect(queryAskField()).toBeUndefined();
		expectClosedNote();
		expect(listedQuestions(server)).toEqual(["Is the exam open book?"]);
	});

	test("replaced by a question, with Q&A on, the panel stays open without the slot's prompt", async () => {
		const { server } = await boot(newServer({}, { qa: QA_ON }));
		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: { open: true, slot: true, perMinute: 5 } });
		await vi.waitFor(() => expect(innermost(SLOT_PROMPT)).not.toBeNull());

		await change(server, { currentQuestionId: mcq.id, questionPhase: "open", qa: QA_ON });

		await vi.waitFor(() => expect(innermost(mcq.prompt)).not.toBeNull());
		expect(innermost(SLOT_PROMPT)).toBeNull();
		expect(askField()).toBeDefined();
	});

	test("what the student was typing survives the slot arriving and going, Q&A on", async () => {
		const { server } = await boot(newServer({}, { qa: QA_ON }));
		await type(askField(), "Half a thought");

		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: { open: true, slot: true, perMinute: 5 } });
		await vi.waitFor(() => expect(innermost(SLOT_PROMPT)).not.toBeNull());
		expect(askField().value, "kept when the slot arrives").toBe("Half a thought");

		await change(server, { currentQuestionId: null, questionPhase: null, qa: QA_ON });
		expect(innermost(SLOT_PROMPT)).toBeNull();
		expect(askField().value, "kept when the slot goes").toBe("Half a thought");
	});

	test("what the student was typing survives a slot replaced by a question", async () => {
		const { server } = await boot();
		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: SLOT_OPEN });
		await type(askField(), "Half a thought");

		await change(server, { currentQuestionId: mcq.id, questionPhase: "open", qa: { open: true, slot: false, perMinute: 5 } });

		await vi.waitFor(() => expect(innermost(mcq.prompt)).not.toBeNull());
		expect(askField().value).toBe("Half a thought");
	});

	test("criterion 7: the slot plugin's student components are never mounted", async () => {
		const { server } = await boot();

		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: SLOT_OPEN });
		await vi.waitFor(() => expect(innermost(SLOT_PROMPT)).not.toBeNull());
		await settle();

		expect(innermost(SLOT_ANSWER_HINT), "QaAnswer is not mounted").toBeNull();
		expect(innermost("This slot took questions, not answers"), "QaFeedback is not mounted").toBeNull();

		await change(server, { answerRevealed: true });
		expect(innermost("This slot took questions, not answers"), "QaFeedback is not mounted on a reveal").toBeNull();
	});
});

describe("criteria 2 and 5: asking", () => {
	test("a field labelled \"Your question\" with a visible count out of 200, and an Ask button", async () => {
		await boot(newServer({}, { qa: QA_ON }));

		const field = askField();
		expect(control(ASK).tagName).toBe("BUTTON");
		await type(field, "Why?");

		const compact = mainText().split(" ").join("");
		const counted = [`4/${QA_QUESTION_MAX_LENGTH}`, `4of${QA_QUESTION_MAX_LENGTH}`].some((count) => compact.includes(count));
		expect(counted, "the count says 4 of 200").toBe(true);
	});

	test("asking posts the text as JSON, clears the field, adds the question at the end of the list and says so politely", async () => {
		const own = [ownQuestion(1, "What is a monad?")];
		const { axios, server } = await boot(newServer({ own }, { qa: QA_ON }));
		const before = politeTexts();

		await ask("Why?");

		expect(askCalls(axios)).toHaveLength(1);
		const [, body, options] = askCalls(axios)[0] as [string, unknown, { headers?: Record<string, string> }];
		expect(askQaQuestionRequestSchema.parse(body).text).toBe("Why?");
		expect(options?.headers?.["Content-Type"]).toBe("application/json");
		expect(askField().value).toBe("");
		heading(LIST_HEADING);
		expect(listedQuestions(server)).toEqual(["What is a monad?", "Why?"]);
		expectNewPoliteAnnouncement(before, "the question being sent is announced");
	});

	test("the field is in a form, so pressing Enter asks", async () => {
		const { axios, server } = await boot(newServer({}, { qa: QA_ON }));

		const field = askField();
		await type(field, "Why?");
		const form = field.closest("form");
		expect(form, "the field is in a form").not.toBeNull();
		form!.requestSubmit();
		await settle();

		expect(askCalls(axios)).toHaveLength(1);
		expect(listedQuestions(server)).toEqual(["Why?"]);
	});

	test("an empty question is refused with the schema's message and sends nothing", async () => {
		const { axios } = await boot(newServer({}, { qa: QA_ON }));

		await type(askField(), "   ");
		control(ASK).click();
		await settle();

		expectFieldError(EMPTY_MESSAGE);
		expect(askCalls(axios)).toHaveLength(0);
	});

	test("a question over 200 characters is refused with the schema's message; one of exactly 200 is sent", async () => {
		const { axios, server } = await boot(newServer({}, { qa: QA_ON }));

		await ask("a".repeat(QA_QUESTION_MAX_LENGTH + 1));
		expectFieldError(TOO_LONG_MESSAGE);
		expect(askCalls(axios)).toHaveLength(0);

		await ask("b".repeat(QA_QUESTION_MAX_LENGTH));
		expect(askCalls(axios)).toHaveLength(1);
		expect(server.own.map((question) => question.text.length)).toEqual([QA_QUESTION_MAX_LENGTH]);
		expect(innermost(TOO_LONG_MESSAGE), "the earlier message goes").toBeNull();
	});

	test("a 409 QA_CLOSED shows the server's sentence, keeps the text and lists nothing", async () => {
		const { server } = await boot(newServer({}, { qa: QA_ON }));
		server.state = { ...server.state, qa: QA_OFF };

		await ask("Why?");

		expectFieldError(QA_CLOSED);
		expect(askField().value, "the text is kept").toBe("Why?");
		expect(withdrawButtons()).toEqual([]);
	});

	test("a 409 QA_SESSION_FULL shows the server's sentence", async () => {
		const { server } = await boot(newServer({}, { qa: QA_ON }));
		server.askFailure = failure(409, QA_SESSION_FULL, ME_QA);

		await ask("Why?");

		expectFieldError(QA_SESSION_FULL);
		expect(askField().value, "the text is kept").toBe("Why?");
	});

	test("a 429 shows the server's sentence with its limit and keeps the text to try again", async () => {
		const { server } = await boot(newServer({}, { qa: { open: true, slot: false, perMinute: 3 } }));
		server.askFailure = failure(429, tooManyQaQuestions(3), ME_QA, { "retry-after": "40" });

		await ask("Why?");

		expectFieldError(tooManyQaQuestions(3));
		expect(askField().value).toBe("Why?");
		expect(withdrawButtons()).toEqual([]);
	});

	test("a 400 from the server shows its message", async () => {
		const { server } = await boot(newServer({}, { qa: QA_ON }));
		const message = "Your question must contain at least one visible character.";
		server.askFailure = failure(400, message, ME_QA);

		await ask("Why?");

		expectFieldError(message);
	});

	test("a 401 NOT_JOINED shows the server's sentence", async () => {
		const { server } = await boot(newServer({}, { qa: QA_ON }));
		server.askFailure = failure(401, NOT_JOINED, ME_QA);

		await ask("Why?");

		expectFieldError(NOT_JOINED);
	});

	test("while a question is on its way Ask is disabled, the text stays, and pressing again sends it once", async () => {
		const { axios, server } = await boot(newServer({}, { qa: QA_ON }));
		const gate = deferred<unknown>();
		server.askGate = gate.promise;

		await type(askField(), "Why?");
		control(ASK).click();
		await flushPromises();

		expect(isDisabled(control(ASK)), "Ask is disabled while the request is in flight").toBe(true);
		expect(askField().value, "the field keeps the text while it is sent").toBe("Why?");
		control(ASK).click();
		askField().closest("form")?.requestSubmit();
		await flushPromises();

		server.askGate = null;
		gate.resolve(undefined);
		await settle();

		expect(askCalls(axios)).toHaveLength(1);
		expect(listedQuestions(server)).toEqual(["Why?"]);
		expect(isDisabled(control(ASK))).toBe(false);
	});
});

describe("criterion 6: the student's own questions", () => {
	test("they are read from GET /api/participants/me/qa, oldest first, and a reload keeps them", async () => {
		const { server } = await boot(newServer({}, { qa: QA_ON }));
		await ask("First?");
		await ask("Second?");

		await reload(server);

		heading(LIST_HEADING);
		expect(listedQuestions(server)).toEqual(["First?", "Second?"]);
	});

	test("each question has a native Withdraw button named with its text", async () => {
		const own = [ownQuestion(1, "Why?"), ownQuestion(2, "How?")];
		await boot(newServer({ own }, { qa: QA_ON }));

		const buttons = withdrawButtons();
		expect(buttons.map(accessibleName)).toEqual([expect.stringContaining("Why?"), expect.stringContaining("How?")]);
		for (const button of buttons) {
			expect(button.tagName).toBe("BUTTON");
		}
	});

	test("withdrawing sends DELETE with the id as a JSON body, removes the question and says so politely", async () => {
		const own = [ownQuestion(1, "Why?"), ownQuestion(2, "How?")];
		const whyId = own[0].id;
		const { axios, server } = await boot(newServer({ own }, { qa: QA_ON }));
		const before = politeTexts();

		withdrawButton("Why?").click();
		await settle();

		expect(withdrawCalls(axios)).toHaveLength(1);
		const [, options] = withdrawCalls(axios)[0] as [string, { data?: unknown, headers?: Record<string, string> }];
		expect(withdrawQaQuestionRequestSchema.parse(options?.data)).toEqual({ id: whyId });
		expect(options?.headers?.["Content-Type"]).toBe("application/json");
		expect(listedQuestions(server)).toEqual(["How?"]);
		expectNewPoliteAnnouncement(before, "the withdrawal is announced");
	});

	test("a question can be withdrawn while Q&A is off", async () => {
		const own = [ownQuestion(1, "Why?")];
		const { axios } = await boot(newServer({ own }));

		withdrawButton("Why?").click();
		await settle();

		expect(withdrawCalls(axios)).toHaveLength(1);
		expect(withdrawButtons()).toEqual([]);
	});

	test("a 404 removes the question too: it is already gone", async () => {
		const own = [ownQuestion(1, "Why?"), ownQuestion(2, "How?")];
		const server = newServer({ own }, { qa: QA_ON });
		await boot(server);
		server.own = [own[1]];

		withdrawButton("Why?").click();
		await settle();

		expect(listedQuestions(server)).toEqual(["How?"]);
	});

	test("a 409 once the session has ended shows the server's sentence and keeps the question", async () => {
		const own = [ownQuestion(1, "Why?")];
		const server = newServer({ own }, { qa: QA_ON });
		await boot(server);
		// Ended before this phone heard of it.
		server.state = { ...server.state, status: "ended", qa: QA_OFF };

		withdrawButton("Why?").click();
		await settle();

		const shown = innermost(QA_CLOSED);
		expect(shown, "the server's sentence is shown").not.toBeNull();
		expect(inLiveRegion(shown, ["alert", "status"]), "and announced").toBe(true);
		expect(listedQuestions(server)).toEqual(["Why?"]);
	});
});

describe("criterion 9: questions are plain text", () => {
	const markup = "<img src=x onerror=alert(1)>";
	const maths = "$x$ and **bold**";

	function expectPlain(text: string) {
		expect(exactly(text), `"${text}" is shown as it was typed`).toBeDefined();
	}

	function expectNoMarkup() {
		expect(document.querySelector("img[src='x']"), "no image is created").toBeNull();
		expect(document.querySelector("[onerror]"), "no handler attribute is created").toBeNull();
		expect(document.querySelector(".katex"), "no maths is rendered").toBeNull();
		expect([...document.querySelectorAll("strong, b")].map((element) => element.textContent)).not.toContain("bold");
	}

	test("a question asked here shows literally, in the list and in its Withdraw button's name", async () => {
		const { server } = await boot(newServer({}, { qa: QA_ON }));

		await ask(markup);
		await ask(maths);

		expect(listedQuestions(server)).toEqual([markup, maths]);
		expectPlain(markup);
		expectPlain(maths);
		expectNoMarkup();
	});

	test("questions read back after a reload show literally too", async () => {
		await boot(newServer({ own: [ownQuestion(1, markup), ownQuestion(2, maths)] }, { qa: QA_ON }));

		expect(withdrawButtons().map(accessibleName)).toEqual([expect.stringContaining(markup), expect.stringContaining(maths)]);
		expectPlain(markup);
		expectPlain(maths);
		expectNoMarkup();
	});
});

describe("criterion 10: accessibility of the student's Q&A", () => {
	test("the field, Ask and each Withdraw are native controls in the tab order, in that order, with no positive tabindex", async () => {
		const own = [ownQuestion(1, "Why?"), ownQuestion(2, "How?")];
		await boot(newServer({ own }, { qa: QA_ON }));

		const field = askField();
		const askButton = control(ASK);
		const withdraws = withdrawButtons();
		expect(withdraws).toHaveLength(2);
		const inOrder = [field, askButton, ...withdraws];
		for (const element of inOrder) {
			expect(element.tabIndex, `${accessibleName(element)} is in the tab order`).toBe(0);
			expect(isDisabled(element)).toBe(false);
		}
		expect(askButton.tagName).toBe("BUTTON");
		for (let index = 1; index < inOrder.length; index++) {
			expect(precedes(inOrder[index - 1], inOrder[index]), `${accessibleName(inOrder[index - 1])} comes before ${accessibleName(inOrder[index])}`).toBe(true);
		}
		const positive = [...document.querySelectorAll<HTMLElement>("[tabindex]")].filter((element) => element.tabIndex > 0);
		expect(positive, "no positive tabindex").toEqual([]);
	});

	test("the field and the list fit a 360px phone: nothing in the panel has an inline width over 360px", async () => {
		await boot(newServer({ own: [ownQuestion(1, "Why?")] }, { qa: QA_ON }));

		heading(PANEL_HEADING);
		const tooWide = [...document.querySelectorAll<HTMLElement>("main *")].filter((element) => {
			return ["width", "min-width"].some((property) => {
				const value = element.style.getPropertyValue(property);
				return value.endsWith("px") && Number.parseFloat(value) > 360;
			});
		});
		expect(tooWide.map((element) => element.outerHTML.slice(0, 80))).toEqual([]);
	});
});

describe("F18b review findings: focus, a racing prompt read and a slot closed before F18b", () => {
	const PAGE_HEADING = "You’re in as Sam";

	test("a slot that arrives while the page's heading holds focus moves focus to the slot's prompt", async () => {
		const { server } = await boot();
		heading(PAGE_HEADING).focus();
		expect(document.activeElement).toBe(heading(PAGE_HEADING));

		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: SLOT_OPEN });

		await vi.waitFor(() => expect(innermost(SLOT_PROMPT)).not.toBeNull());
		await vi.waitFor(() => expect(squash(document.activeElement?.textContent), "focus is on the prompt").toContain(SLOT_PROMPT));
		expect(panelRegion().contains(document.activeElement)).toBe(true);
	});

	test("a slot that arrives does not take focus from the ask field", async () => {
		const { server } = await boot(newServer({}, { qa: QA_ON }));
		askField().focus();

		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: { open: true, slot: true, perMinute: 5 } });
		await vi.waitFor(() => expect(innermost(SLOT_PROMPT)).not.toBeNull());

		expect(document.activeElement).toBe(askField());
	});

	test("when the slot goes with Q&A on, focus on its prompt moves to the panel's heading", async () => {
		const { server } = await boot(newServer({}, { qa: QA_ON }));
		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: { open: true, slot: true, perMinute: 5 } });
		await vi.waitFor(() => expect(squash(document.activeElement?.textContent)).toContain(SLOT_PROMPT));

		await change(server, { currentQuestionId: null, questionPhase: null, qa: QA_ON });

		expect(innermost(SLOT_PROMPT), "the prompt goes").toBeNull();
		await vi.waitFor(() => expect(document.activeElement).toBe(heading(PANEL_HEADING)));
	});

	test("when the slot and the panel go, focus on the prompt moves to the page's heading", async () => {
		const { server } = await boot();
		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: SLOT_OPEN });
		await vi.waitFor(() => expect(squash(document.activeElement?.textContent)).toContain(SLOT_PROMPT));

		await change(server, { currentQuestionId: null, questionPhase: null, qa: QA_OFF });

		expect(queryHeading(PANEL_HEADING), "the panel goes").toBeUndefined();
		await vi.waitFor(() => expect(document.activeElement).toBe(heading(PAGE_HEADING)));
	});

	test("a prompt read that answers with another question is not shown as the slot's intro", async () => {
		const { axios, server } = await boot();
		const gate = deferred<void>();
		const served = axios.get.getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
		axios.get.mockImplementation(async (...args: unknown[]) => {
			if (args[0] === ME_QUESTION) {
				await gate.promise;
			}
			return served(...args);
		});

		await change(server, { currentQuestionId: slot.id, questionPhase: "open", qa: SLOT_OPEN });
		// The instructor has moved on, and the student's page has not heard yet.
		server.state = { ...server.state, currentQuestionId: mcq.id, questionPhase: "open" };
		gate.resolve(undefined);
		await settle();

		expect(innermost(mcq.prompt), "another question's prompt is not the slot's intro").toBeNull();
	});

	test("a slot closed before F18b shows its prompt and the closed note, and no ask field", async () => {
		await boot(newServer({}, { currentQuestionId: slot.id, questionPhase: "open", qa: { open: false, slot: true, perMinute: 5 } }));

		await vi.waitFor(() => expect(innermost(SLOT_PROMPT)).not.toBeNull());
		expectClosedNote();
		expect(queryAskField()).toBeUndefined();
		expectNoQuestionCard();
	});
});
