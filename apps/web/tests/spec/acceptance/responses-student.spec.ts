import { QUESTION_CLOSED, studentQuestionEnvelopeSchema, submitResponseRequestSchema, type StudentQuestionEnvelope as StudentQuestion, type SubmitResponseRequest } from "@engageed/shared";
import { type McqAnswer } from "@engageed/plugin-mcq";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { uuid, week3 } from "../../questionFixtures";
import { deferred, httpError } from "../../utils";

// Acceptance tests for F8 "responses and live results" (web student slice,
// criteria 12-14), written from the acceptance criteria and
// packages/shared/src/participants.ts before any implementation. As in
// student-join.spec.ts, each test boots the whole app (App.vue, the real
// router, the real join page) on fresh modules, and only the two network
// boundaries are faked: axios (vitest.setup.ts), with the app's response
// interceptors run on every failed request, and the `socket.io-client`
// package, whose `io()` returns a fake socket driven by a fake server below.
// The join page must use the contract: `GET /api/participants/me/question`
// when the open question changes, `PUT /api/participants/me/response` to
// answer, and the `session:state` pushes of `student:watch`. Controls are
// found by role and accessible name, as assistive technology would find them.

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
const NOT_JOINED = "You have not joined a session.";
const STARTED = "2026-11-19T10:00:00.000Z";

// The sentences of criteria 13 and 14.
const SENT = "Answer sent. You can change it until the question closes.";
const CLOSED = "This question is closed";
const SELECT_ALL = "Select all that apply";
const SEND = /^Send answer$/;
const WAITING = /wait/i;

/** As the API does on every change: moves updatedAt forward. */
const later = (iso: string, ms = 1000) => new Date(Date.parse(iso) + ms).toISOString();

/** A multiple-choice question as a student sees it (`studentQuestionEnvelopeSchema`), checked against the contract. */
function studentMcq(n: number, texts: string[], allowMultiple = false): StudentQuestion {
	return studentQuestionEnvelopeSchema.parse({
		id: uuid(1000 + n),
		type: "io.github.m-messer.engageed.mcq",
		prompt: `Student question ${n}`,
		content: { allowMultiple, options: texts.map((text, i) => ({ id: uuid(2000 + n * 10 + i + 1), text })) },
	});
}

const single = studentMcq(1, ["Paris", "Lyon", "Marseille"]);
const multiple = studentMcq(2, ["Two", "Three", "Four", "Five"], true);
const another = studentMcq(3, ["Yes", "No"]);
const optionId = (q: StudentQuestion, text: string) => {
	const found = (q.content as { options: { id: string, text: string }[] }).options.find((o) => o.text === text);
	if (!found) {
		throw new Error(`no option ${text}`);
	}
	return found.id;
};

type Answer = SubmitResponseRequest["answer"];

type Server = {
	/** The session the participant joined, as `sessionStateSchema` describes it. */
	state: State
	/** Every question of the session as a student would see it, by id. */
	questions: StudentQuestion[]
	/** The answers this participant has stored, by question id. */
	answers: Map<string, Answer>
	/** Whether the browser holds a participant cookie for the session. */
	joined: boolean
};

let wrapper: VueWrapper | undefined;

/**
 * The fake API behind axios, following the contract: `me` answers for the
 * participant; `me/question` answers the open question and this
 * participant's stored answer, or nulls between questions and once ended;
 * `me/response` stores an answer to the open question (last write wins) or
 * answers 409 QUESTION_CLOSED, or 400 for an answer the question cannot take.
 */
function serve(axios: Axios, server: Server) {
	axios.get.mockImplementation(async (url: string) => {
		if (url === "/api/auth/me") {
			throw httpError(401, { error: "You are not signed in." }, url);
		}
		if (!server.joined && (url === ME || url === ME_QUESTION)) {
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
			const question = server.questions.find((q) => q.id === id) ?? null;
			return { status: 200, data: {
				question,
				phase: question === null ? null : "open",
				answer: (question && server.answers.get(question.id)) ?? null,
				feedback: null,
			} };
		}
		throw httpError(404, { error: "Not found." }, url);
	});

	axios.put.mockImplementation(async (url: string, body: unknown) => {
		if (url !== ME_RESPONSE) {
			throw httpError(404, { error: "Not found." }, url);
		}
		if (!server.joined) {
			throw httpError(401, { error: NOT_JOINED }, url);
		}
		const parsed = submitResponseRequestSchema.safeParse(body);
		if (!parsed.success) {
			throw httpError(400, { error: parsed.error.issues[0]?.message ?? "Invalid request." }, url);
		}
		const { questionId } = parsed.data;
		const answer = parsed.data.answer as McqAnswer;
		if (server.state.status !== "live" || server.state.currentQuestionId !== questionId) {
			throw httpError(409, { error: QUESTION_CLOSED }, url);
		}
		const question = server.questions.find((q) => q.id === questionId)!;
		const content = question.content as { allowMultiple: boolean, options: { id: string }[] };
		if (answer.optionIds.some((id) => !content.options.some((o) => o.id === id))) {
			throw httpError(400, { error: "Each option must be one of the question's options." }, url);
		}
		if (!content.allowMultiple && answer.optionIds.length > 1) {
			throw httpError(400, { error: "You can choose only one option." }, url);
		}
		server.answers.set(questionId, answer);
		return { status: 200, data: { answer, updatedAt: later(server.state.updatedAt, 500) } };
	});
}

/** Runs the response interceptors the app registered on every failed request, as axios does. */
function runInterceptors(axios: Axios) {
	const onRejected = () =>
		axios.interceptors.response.use.mock.calls
			.map((call) => call[1] as ((error: unknown) => unknown) | undefined)
			.filter((handler): handler is (error: unknown) => unknown => typeof handler === "function");
	for (const method of ["get", "post", "put"] as const) {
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

function newServer(overrides: Partial<Server> = {}): Server {
	return {
		state: { sessionId: SESSION_ID, status: "live", currentQuestionId: null, questionPhase: null, answerRevealed: false, resultsShown: false, updatedAt: STARTED, qa: { open: false, slot: false, perMinute: 5 } },
		questions: [single, multiple, another],
		answers: new Map(),
		joined: true,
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

const openQuestion = (server: Server, q: StudentQuestion) => change(server, { currentQuestionId: q.id, questionPhase: "open" });
const closeQuestion = (server: Server) => change(server, { currentQuestionId: null, questionPhase: null });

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
	if (el instanceof HTMLFieldSetElement) {
		return el.querySelector("legend")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
	}
	if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
		return [...(el.labels ?? [])].map((label) => label.textContent?.trim() ?? "").find(Boolean) ?? "";
	}
	return el.textContent?.replace(/\s+/g, " ").trim() ?? "";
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

function queryControl(name: RegExp, scope: ParentNode = document): HTMLElement | undefined {
	return controls(scope).find((el) => name.test(accessibleName(el)));
}

function control(name: RegExp, scope: ParentNode = document): HTMLElement {
	const found = queryControl(name, scope);
	if (!found) {
		throw new Error(`no control named ${name}; have: ${controls(scope).map((el) => JSON.stringify(accessibleName(el))).join(", ")}`);
	}
	return found;
}

/** The visible inputs of a type: radios or checkboxes. */
function inputs(type: "radio" | "checkbox"): HTMLInputElement[] {
	return [...document.querySelectorAll<HTMLInputElement>(`input[type=${type}]`)].filter((el) => !isHidden(el));
}

function choices(): HTMLInputElement[] {
	return [...inputs("radio"), ...inputs("checkbox")];
}

/** The option control named by its text. */
function choice(text: string): HTMLInputElement {
	const found = choices().find((el) => accessibleName(el) === text);
	if (!found) {
		throw new Error(`no option named "${text}"; have: ${choices().map((el) => JSON.stringify(accessibleName(el))).join(", ")}`);
	}
	return found;
}

/** The group a control is in: a fieldset, or an element with role group or radiogroup. */
function groupOf(el: Element): Element | null {
	for (let node = el.parentElement; node; node = node.parentElement) {
		if (node instanceof HTMLFieldSetElement) {
			return node;
		}
		const role = node.getAttribute("role");
		if (role === "group" || role === "radiogroup") {
			return node;
		}
	}
	return null;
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

function expectAnnounced(text: string | RegExp, roles = ["status", "alert"]) {
	const shown = innermost(text);
	expect(shown, `"${text}" is shown`).not.toBeNull();
	expect(inLiveRegion(shown, roles), `"${text}" is in a live region`).toBe(true);
}

const questionCalls = (axios: Axios) => axios.get.mock.calls.filter(([url]) => url === ME_QUESTION).length;
const meCalls = (axios: Axios) => axios.get.mock.calls.filter(([url]) => url === ME).length;
const responseCalls = (axios: Axios) => axios.put.mock.calls.filter(([url]) => url === ME_RESPONSE);

/** The bodies of the answers sent, as the API would read them. */
function sentBodies(axios: Axios): SubmitResponseRequest[] {
	return responseCalls(axios).map(([, body]) => submitResponseRequestSchema.parse(body));
}

async function pick(text: string) {
	choice(text).click();
	await settle();
}

async function send() {
	control(SEND).click();
	await settle();
}

/** Nothing can be sent: no enabled Send answer control, and pressing any there is sends nothing. */
async function expectCannotSend(axios: Axios) {
	const before = responseCalls(axios).length;
	const button = queryControl(SEND);
	if (button) {
		expect((button as HTMLButtonElement).disabled || button.getAttribute("aria-disabled") === "true", "Send answer is disabled").toBe(true);
		button.click();
		await settle();
	}
	for (const input of choices()) {
		expect(input.disabled, `option "${accessibleName(input)}" is disabled`).toBe(true);
	}
	expect(responseCalls(axios), "nothing was sent").toHaveLength(before);
}

beforeEach(() => {
	document.body.innerHTML = "";
	realtime.server.reset();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("between questions", () => {
	test("with no open question the student keeps the waiting view, with no options and nothing to send", async () => {
		await boot();

		expect(mainText()).toMatch(/You[’']re in as Sam/);
		expect(mainText()).toMatch(WAITING);
		expect(choices()).toEqual([]);
		expect(queryControl(SEND)).toBeUndefined();
	});
});

describe("criterion 12: the open question appears without a reload", () => {
	test("when session:state opens a question, the page fetches me/question and shows the prompt and a labelled radio per option", async () => {
		const { axios, server } = await boot();
		const mesBefore = meCalls(axios);

		await openQuestion(server, single);

		expect(questionCalls(axios), "asked for the open question").toBeGreaterThan(0);
		expect(innermost(single.prompt), "the prompt is shown").not.toBeNull();
		const radios = inputs("radio");
		expect(radios.map(accessibleName)).toEqual(["Paris", "Lyon", "Marseille"]);
		expect(radios.every((r) => !r.checked), "nothing chosen yet").toBe(true);
		expect(inputs("checkbox")).toEqual([]);
		expect(control(SEND).tagName).toBe("BUTTON");
		expect(meCalls(axios), "no reload").toBe(mesBefore);
	});

	test("single choice: the radios are one named group, so the arrow keys move between them, and choosing one unchooses another", async () => {
		const { server } = await boot();
		await openQuestion(server, single);

		const radios = inputs("radio");
		expect(radios.map(accessibleName), "a radio per option").toEqual(["Paris", "Lyon", "Marseille"]);
		const name = radios[0].name;
		expect(name, "the radios share a name").not.toBe("");
		expect(radios.every((r) => r.name === name)).toBe(true);
		const group = groupOf(radios[0]);
		expect(group, "the radios are in a group").not.toBeNull();
		expect(radios.every((r) => groupOf(r) === group)).toBe(true);
		expect(accessibleName(group!), "the group is named").not.toBe("");

		await pick("Paris");
		await pick("Lyon");
		expect(inputs("radio").map((r) => r.checked)).toEqual([false, true, false]);
	});

	test("allowMultiple: checkboxes in a group headed \"Select all that apply\"", async () => {
		const { server } = await boot();

		await openQuestion(server, multiple);

		expect(innermost(multiple.prompt)).not.toBeNull();
		const boxes = inputs("checkbox");
		expect(boxes.map(accessibleName)).toEqual(["Two", "Three", "Four", "Five"]);
		expect(inputs("radio")).toEqual([]);
		const group = groupOf(boxes[0]);
		expect(group, "the checkboxes are in a group").not.toBeNull();
		expect(boxes.every((b) => groupOf(b) === group)).toBe(true);
		expect(accessibleName(group!)).toContain(SELECT_ALL);

		await pick("Two");
		await pick("Five");
		expect(inputs("checkbox").map((b) => b.checked)).toEqual([true, false, false, true]);
	});

	test("the options and Send answer are native controls in the tab order, so they work from the keyboard", async () => {
		const { server } = await boot();
		await openQuestion(server, single);

		for (const input of choices()) {
			expect(input.disabled).toBe(false);
			expect(input.tabIndex).toBeGreaterThanOrEqual(0);
		}
		const button = control(SEND);
		expect(button.tagName).toBe("BUTTON");
		expect(button.tabIndex).toBeGreaterThanOrEqual(0);
	});

	test("a reloaded student whose session has a question open sees it straight away", async () => {
		const server = newServer({ state: {
			sessionId: SESSION_ID,
			status: "live",
			currentQuestionId: single.id,
			questionPhase: "open",
			answerRevealed: false,
			resultsShown: false,
			updatedAt: STARTED,
			qa: { open: false, slot: false, perMinute: 5 },
		} });
		const { axios } = await boot(server);

		expect(questionCalls(axios)).toBeGreaterThan(0);
		expect(innermost(single.prompt)).not.toBeNull();
		expect(inputs("radio").map(accessibleName)).toEqual(["Paris", "Lyon", "Marseille"]);
	});

	test("after a dropped connection it watches again and shows a question opened meanwhile", async () => {
		const { axios, server } = await boot();
		const watchedBefore = realtime.server.studentWatches;

		realtime.server.drop();
		await settle();
		// Opened while this phone could not hear it.
		server.state = { ...server.state, currentQuestionId: single.id, questionPhase: "open", updatedAt: later(server.state.updatedAt) };
		realtime.server.states.set(SESSION_ID, { ...server.state });
		realtime.server.reconnect();
		await settle();

		expect(realtime.server.studentWatches).toBeGreaterThan(watchedBefore);
		expect(questionCalls(axios)).toBeGreaterThan(0);
		expect(innermost(single.prompt)).not.toBeNull();
		expect(realtime.server.watches, "never the instructor's watch").toEqual([]);
	});

	test("moving straight to another question shows the new one with nothing chosen", async () => {
		const { axios, server } = await boot();
		await openQuestion(server, single);
		await pick("Paris");
		await send();

		await openQuestion(server, another);

		expect(innermost(another.prompt)).not.toBeNull();
		expect(innermost(single.prompt)).toBeNull();
		expect(inputs("radio").map(accessibleName)).toEqual(["Yes", "No"]);
		expect(inputs("radio").every((r) => !r.checked)).toBe(true);
		expect(innermost(SENT), "the old confirmation is gone").toBeNull();
		await pick("No");
		await send();
		expect(sentBodies(axios).at(-1)).toEqual({ questionId: another.id, answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [optionId(another, "No")] } });
	});
});

describe("criterion 13: sending an answer, and changing it", () => {
	test("Send answer PUTs the contract's body as JSON and says it was sent in a live region", async () => {
		const { axios, server } = await boot();
		await openQuestion(server, single);
		expect(innermost(SENT), "not before sending").toBeNull();

		await pick("Lyon");
		await send();

		expect(responseCalls(axios)).toHaveLength(1);
		const [, body, options] = responseCalls(axios)[0] as [string, unknown, { headers?: Record<string, string> }];
		expect(body).toEqual({ questionId: single.id, answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [optionId(single, "Lyon")] } });
		expect(options?.headers?.["Content-Type"]).toBe("application/json");
		expectAnnounced(SENT, ["status"]);
		expect(server.answers.get(single.id)).toEqual({ type: "io.github.m-messer.engageed.mcq", optionIds: [optionId(single, "Lyon")] });
	});

	test("with allowMultiple, every ticked option is sent", async () => {
		const { axios, server } = await boot();
		await openQuestion(server, multiple);

		await pick("Two");
		await pick("Three");
		await pick("Five");
		await pick("Three");
		await send();

		expect(responseCalls(axios)).toHaveLength(1);
		const [sent] = sentBodies(axios);
		expect(sent.questionId).toBe(multiple.id);
		expect(sent.answer.type).toBe("io.github.m-messer.engageed.mcq");
		expect([...(sent.answer as McqAnswer).optionIds].sort()).toEqual([optionId(multiple, "Two"), optionId(multiple, "Five")].sort());
		expectAnnounced(SENT, ["status"]);
	});

	test("changing the choice and sending again PUTs the new answer", async () => {
		const { axios, server } = await boot();
		await openQuestion(server, single);
		await pick("Paris");
		await send();

		await pick("Marseille");
		await send();

		expect(sentBodies(axios).map((b) => b.answer)).toEqual([
			{ type: "io.github.m-messer.engageed.mcq", optionIds: [optionId(single, "Paris")] },
			{ type: "io.github.m-messer.engageed.mcq", optionIds: [optionId(single, "Marseille")] },
		]);
		expect(server.answers.get(single.id)).toEqual({ type: "io.github.m-messer.engageed.mcq", optionIds: [optionId(single, "Marseille")] });
		expectAnnounced(SENT, ["status"]);
	});

	test("a refresh shows the answer already sent selected, and it can still be changed", async () => {
		const { server } = await boot();
		await openQuestion(server, single);
		await pick("Lyon");
		await send();

		const { axios } = await reload(server);

		expect(innermost(single.prompt)).not.toBeNull();
		expect(choice("Lyon").checked).toBe(true);
		expect(choice("Paris").checked).toBe(false);
		await pick("Paris");
		await send();
		expect(sentBodies(axios)).toEqual([{ questionId: single.id, answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [optionId(single, "Paris")] } }]);
	});

	test("a stored answer with several options shows each of them ticked", async () => {
		const server = newServer({
			state: {
				sessionId: SESSION_ID,
				status: "live",
				currentQuestionId: multiple.id,
				questionPhase: "open",
				answerRevealed: false,
				resultsShown: false,
				updatedAt: STARTED,
				qa: { open: false, slot: false, perMinute: 5 },
			},
			answers: new Map([[multiple.id, { type: "io.github.m-messer.engageed.mcq", optionIds: [optionId(multiple, "Three"), optionId(multiple, "Four")] }]]),
		});
		await boot(server);

		expect(inputs("checkbox").map((b) => b.checked)).toEqual([false, true, true, false]);
	});

	test("Send answer with nothing chosen sends nothing, and an enabled button says why, announced", async () => {
		const { axios, server } = await boot();
		await openQuestion(server, single);

		const button = control(SEND) as HTMLButtonElement;
		await send();

		expect(responseCalls(axios)).toHaveLength(0);
		// A button left enabled must say why nothing was sent: the contract's message.
		if (!button.disabled) {
			expectAnnounced("You must choose an option.");
		}
	});

	test("pressing Send answer twice while the first is on its way sends once", async () => {
		const { axios, server } = await boot();
		await openQuestion(server, single);
		const pending = deferred<unknown>();
		const original = axios.put.getMockImplementation() as Handler;
		axios.put.mockImplementation(async (...args: unknown[]) => {
			await pending.promise;
			return original(...args);
		});

		await pick("Paris");
		control(SEND).click();
		await flushPromises();
		queryControl(SEND)?.click();
		await flushPromises();
		pending.resolve(undefined);
		await settle();

		expect(responseCalls(axios)).toHaveLength(1);
		expectAnnounced(SENT, ["status"]);
	});
});

describe("criterion 14: the question closes", () => {
	test("when session:state clears the open question, the student is told it is closed, live, and cannot send", async () => {
		const { axios, server } = await boot();
		await openQuestion(server, single);
		await pick("Paris");

		await closeQuestion(server);

		expectAnnounced(CLOSED);
		await expectCannotSend(axios);
	});

	test("a question closed after answering still says it is closed, and the answer cannot be changed", async () => {
		const { axios, server } = await boot();
		await openQuestion(server, single);
		await pick("Paris");
		await send();

		await closeQuestion(server);

		expectAnnounced(CLOSED);
		await expectCannotSend(axios);
		expect(responseCalls(axios)).toHaveLength(1);
	});

	test("when the session ends with a question open, nothing more can be sent and the student is told", async () => {
		const { axios, server } = await boot();
		await openQuestion(server, single);
		expect(choices().map(accessibleName), "the question was shown").toEqual(["Paris", "Lyon", "Marseille"]);

		await change(server, { status: "ended", currentQuestionId: null, questionPhase: null });

		expectAnnounced(new RegExp(`${CLOSED}|has ended`));
		await expectCannotSend(axios);
	});

	test("the next question to open replaces the closed message and can be answered", async () => {
		const { axios, server } = await boot();
		await openQuestion(server, single);
		await closeQuestion(server);
		expectAnnounced(CLOSED);

		await openQuestion(server, another);

		expect(innermost(CLOSED)).toBeNull();
		await pick("Yes");
		await send();
		expect(sentBodies(axios)).toEqual([{ questionId: another.id, answer: { type: "io.github.m-messer.engageed.mcq", optionIds: [optionId(another, "Yes")] } }]);
	});

	test("a send refused with 409 because the question closed first shows the API's message", async () => {
		const { axios, server } = await boot();
		await openQuestion(server, single);
		await pick("Paris");
		// Closed at the API before this phone heard about it.
		server.state = { ...server.state, currentQuestionId: null, questionPhase: null, updatedAt: later(server.state.updatedAt) };

		await send();

		expect(responseCalls(axios)).toHaveLength(1);
		expectAnnounced(QUESTION_CLOSED);
		expect(innermost(SENT)).toBeNull();
	});

	test("a send refused with 400 shows the API's message and keeps the choice", async () => {
		const { axios, server } = await boot();
		await openQuestion(server, single);
		await pick("Lyon");
		const message = "Each option must be one of the question's options.";
		axios.put.mockRejectedValueOnce(httpError(400, { error: message }, ME_RESPONSE));

		await send();

		expectAnnounced(message);
		expect(innermost(SENT)).toBeNull();
		expect(choice("Lyon").checked).toBe(true);
	});
});
