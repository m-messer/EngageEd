import { joinSessionRequestSchema, studentQuestionEnvelopeSchema, type StudentQuestionEnvelope as StudentQuestion } from "@engageed/shared";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { uuid, week3 } from "../../questionFixtures";
import { httpError } from "../../utils";

// F8 web student slice, a bug found by the F8 Playwright spec: a student who
// joins, or reloads, while a question is open must still see who they are in
// as (F7 criterion 13, "You're in as {name}"), above the question. And a
// student who arrives by joining from /join with a question open must land
// on the question's prompt, the page's h1, as they land on the "You're in as"
// heading when no question is open. The harness is responses-student.spec.ts's:
// the whole app on fresh modules, with only axios and socket.io-client faked.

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
const JOIN = "/api/participants";
const ME = "/api/participants/me";
const ME_QUESTION = "/api/participants/me/question";
const NOT_JOINED = "You have not joined a session.";
const STARTED = "2026-11-19T10:00:00.000Z";
const YOURE_IN = (name: string) => new RegExp(`You[’']re in as ${name}`);

const question: StudentQuestion = studentQuestionEnvelopeSchema.parse({
	id: uuid(1001),
	type: "io.github.m-messer.engageed.mcq",
	prompt: "Student question 1",
	content: { allowMultiple: false, options: [{ id: uuid(2011), text: "Paris" }, { id: uuid(2012), text: "Lyon" }] },
});

type Server = {
	/** The participant's display name, once this browser has joined; null before. */
	name: string | null
};

let wrapper: VueWrapper | undefined;

/** The fake API: a live session with `question` open, which a POST to /api/participants joins. */
function serve(axios: Axios, server: Server) {
	const state = {
		sessionId: SESSION_ID,
		status: "live" as const,
		currentQuestionId: question.id,
		questionPhase: "open" as const,
		answerRevealed: false,
		resultsShown: false,
		updatedAt: STARTED,
		qa: { open: false, slot: false, perMinute: 5 },
	};
	realtime.server.states.set(SESSION_ID, { ...state });
	realtime.server.participantOf = server.name ? SESSION_ID : null;
	const response = () => ({
		participant: { id: PARTICIPANT_ID, displayName: server.name },
		session: { ...state, joinCode: CODE, collectionTitle: week3.title },
	});
	axios.get.mockImplementation(async (url: string) => {
		if (url === "/api/auth/me") {
			throw httpError(401, { error: "You are not signed in." }, url);
		}
		if (!server.name && (url === ME || url === ME_QUESTION)) {
			throw httpError(401, { error: NOT_JOINED }, url);
		}
		if (url === ME) {
			return { status: 200, data: response() };
		}
		if (url === ME_QUESTION) {
			return { status: 200, data: { question, phase: "open", answer: null, feedback: null } };
		}
		throw httpError(404, { error: "Not found." }, url);
	});
	axios.post.mockImplementation(async (url: string, body: unknown) => {
		if (url !== JOIN) {
			throw httpError(404, { error: "Not found." }, url);
		}
		const parsed = joinSessionRequestSchema.safeParse(body);
		if (!parsed.success) {
			throw httpError(400, { error: parsed.error.issues[0]?.message ?? "Invalid request." }, url);
		}
		if (parsed.data.joinCode !== CODE) {
			throw httpError(404, { error: "No live session has that code." }, url);
		}
		server.name = parsed.data.displayName;
		realtime.server.participantOf = SESSION_ID;
		return { status: 201, data: response() };
	});
}

/** Runs the response interceptors the app registered on every failed request, as axios does. */
function runInterceptors(axios: Axios) {
	const onRejected = () =>
		axios.interceptors.response.use.mock.calls
			.map((call) => call[1] as ((error: unknown) => unknown) | undefined)
			.filter((handler): handler is (error: unknown) => unknown => typeof handler === "function");
	for (const method of ["get", "post"] as const) {
		const impl = axios[method].getMockImplementation() as ((...args: unknown[]) => Promise<unknown>) | undefined;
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

/** Boots the app at `path` on the fake API. */
async function boot(path: string, server: Server) {
	vi.resetModules();
	const axios = (await import("axios")).default as unknown as Axios;
	axios.get.mockReset();
	axios.put.mockReset();
	axios.post.mockReset();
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
	return { axios, router };
}

async function settle() {
	for (let i = 0; i < 8; i++) {
		await flushPromises();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

function field(label: RegExp): HTMLInputElement {
	const found = [...document.querySelectorAll<HTMLInputElement>("input")].find((el) =>
		[...(el.labels ?? [])].some((l) => label.test(l.textContent ?? "")),
	);
	if (!found) {
		throw new Error(`no field labelled ${label}`);
	}
	return found;
}

async function type(el: HTMLInputElement, value: string) {
	el.value = value;
	el.dispatchEvent(new Event("input", { bubbles: true }));
	await settle();
}

function joinButton(): HTMLButtonElement {
	const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find((el) => /^Join\b/i.test(el.textContent?.trim() ?? ""));
	if (!found) {
		throw new Error("no Join button");
	}
	return found;
}

function mainText(): string {
	return (document.querySelector("main") ?? document.body).textContent?.replace(/\s+/g, " ") ?? "";
}

/** The question's prompt while a question is shown: the focusable element under the page's "Question" heading (ADR-005). */
function promptHeading(): HTMLElement | null {
	const prompt = document.querySelector<HTMLElement>("[id$='-prompt'][tabindex='-1']");
	return prompt?.textContent?.includes(question.prompt) ? prompt : null;
}

async function joinFromJoinPage(name: string) {
	const { router } = await boot("/join", { name: null });
	await type(field(/join code/i), CODE);
	await type(field(/name/i), name);
	joinButton().click();
	await settle();
	await vi.waitFor(() => expect(router.currentRoute.value.path).toBe(`/join/${CODE}`));
	await vi.waitFor(() => expect(promptHeading(), "the open question is shown").not.toBeNull());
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

describe("joining while a question is open", () => {
	test("after joining from /join the student sees \"You're in as {name}\" above the open question", async () => {
		await joinFromJoinPage("Sam Student");

		expect(mainText()).toMatch(YOURE_IN("Sam Student"));
		const identity = [...document.querySelectorAll("main *")].find((el) => YOURE_IN("Sam Student").test(el.textContent ?? "") && el.children.length === 0)!;
		expect(identity.tagName, "the prompt stays the page's only h1").not.toBe("H1");
		expect(document.querySelectorAll("h1")).toHaveLength(1);
		expect(identity.compareDocumentPosition(promptHeading()!) & Node.DOCUMENT_POSITION_FOLLOWING, "it comes before the prompt").toBeTruthy();
	});

	test("after joining from /join focus lands on the question's prompt heading", async () => {
		await joinFromJoinPage("Sam Student");

		expect(document.activeElement).toBe(promptHeading());
	});

	test("joining from the session's own link with a question open also lands on the prompt", async () => {
		const { router } = await boot(`/join/${CODE}`, { name: null });
		await type(field(/name/i), "Sam Student");
		joinButton().click();
		await settle();
		await vi.waitFor(() => expect(promptHeading()).not.toBeNull());
		await settle();

		expect(router.currentRoute.value.path).toBe(`/join/${CODE}`);
		expect(mainText()).toMatch(YOURE_IN("Sam Student"));
		expect(document.activeElement).toBe(promptHeading());
	});

	test("a reload with a question open still shows \"You're in as {name}\"", async () => {
		await boot(`/join/${CODE}`, { name: "Sam Student" });
		await vi.waitFor(() => expect(promptHeading(), "the open question is shown").not.toBeNull());

		expect(mainText()).toMatch(YOURE_IN("Sam Student"));
	});
});
