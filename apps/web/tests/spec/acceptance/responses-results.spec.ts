import type { QuestionResultsEnvelope as QuestionResults } from "@engageed/shared";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mcqQuestion, type McqFixture, uuid, week3 } from "../../questionFixtures";
import { deferred, httpError, instructor } from "../../utils";

// Acceptance tests for F8 "responses and live results" (web results slice,
// criterion 15), written from the acceptance criteria and
// packages/shared/src/sessions.ts before any implementation. As in
// live-sessions.spec.ts, each test boots the whole app (App.vue, the real
// router, the real session page) on fresh modules, and only the two network
// boundaries are faked: axios (vitest.setup.ts) and the `socket.io-client`
// package, whose `io()` returns a fake socket driven by a fake server below.
// The session page must use the contract: `GET
// /api/sessions/:sessionId/questions/:questionId/results` when a question
// opens (or is open when the page loads, or the socket rewatches), then the
// instructor room's `session:results` pushes, keeping the highest `version`
// per question. The results are found as assistive technology would find
// them: a region named for its results, with each option's text, count and
// percentage as text beside a progress bar, and the word "Correct" beside an
// icon on correct options. Nothing here names a question type: the page
// must look the results component up in the registry.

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
 * the connection drops, and answer `session:watch` from `server.states` with
 * the contract's ack. `pushResults` plays the worker's `session:results`.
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
		}) {
			server.states.set(state.sessionId, state);
			for (const socket of server.sockets) {
				if (socket.connected && socket.rooms.has(state.sessionId)) {
					socket.fire("session:state", { ...state });
				}
			}
		},
		/**
		 * Sends session:results to every connected socket that watched the session,
		 * as the worker's emitter does to the instructor room.
		 */
		pushResults(results: { sessionId: string }) {
			for (const socket of server.sockets) {
				if (socket.connected && socket.rooms.has(results.sessionId)) {
					socket.fire("session:results", structuredClone(results));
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
const SESSION = `/api/sessions/${SESSION_ID}`;
const CURRENT = `${SESSION}/current-question`;
const CLOSE = `${SESSION}/close-question`;
const sessionPath = `/sessions/${SESSION_ID}`;
const resultsUrl = (question: McqFixture) => `${SESSION}/questions/${question.id}/results`;

// Option texts carry no digits, so the only numbers in a result row are its count and percentage.
const planets = mcqQuestion(1, {
	prompt: "Which planet is largest?",
	content: {
		options: [
			{ id: uuid(3011), text: "Jupiter", correct: true },
			{ id: uuid(3012), text: "Mars", correct: false },
		],
	},
});
const primes = mcqQuestion(2, {
	prompt: "Which of these are prime?",
	content: {
		allowMultiple: true,
		options: [
			{ id: uuid(3021), text: "Seven", correct: true },
			{ id: uuid(3022), text: "Nine", correct: false },
			{ id: uuid(3023), text: "Eleven", correct: true },
		],
	},
});
const colours = mcqQuestion(3, {
	prompt: "Pick a colour",
	content: {
		options: [
			{ id: uuid(3031), text: "Crimson", correct: false },
			{ id: uuid(3032), text: "Teal", correct: false },
		],
	},
});

/** A question's results as the contract describes them: one count per option, in display order. */
function resultsOf(question: McqFixture, version: number, counts: number[], responseCount: number): QuestionResults {
	return {
		sessionId: SESSION_ID,
		questionId: question.id,
		version,
		responseCount,
		type: "io.github.m-messer.engageed.mcq",
		options: question.content.options.map((option, i) => ({ optionId: option.id, count: counts[i] })),
	};
}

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
	questions: McqFixture[]
	session: SessionFixture
	/** What GET results answers, by question id; a question with none answers zeros at version 0. */
	results: Map<string, QuestionResults>
	/** A GET results for this question id waits for the promise before answering. */
	holdResults: Map<string, Promise<unknown>>
};

/**
 * The fake API behind axios. Opening and closing a question is pushed to
 * watchers by the fake Socket.IO server, as the real API does.
 */
function serve(axios: Axios, server: Server) {
	axios.get.mockImplementation(async (url: string) => {
		if (url === "/api/auth/me") {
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
			return { status: 200, data: { session: { ...server.session } } };
		}
		const match = new RegExp(`^${SESSION}/questions/([^/]+)/results$`).exec(url);
		const question = match && server.questions.find((q) => q.id === match[1]);
		if (question) {
			const held = server.holdResults.get(question.id);
			// What the server held when the request arrived, even if it answers later.
			const results = structuredClone(server.results.get(question.id) ?? resultsOf(question, 0, question.content.options.map(() => 0), 0));
			if (held) {
				await held;
			}
			// The results response carries the question as the session showed it (ADR-010).
			return { status: 200, data: { results, question: structuredClone(question) } };
		}
		if (url.startsWith("/api/sessions/")) {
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
			expect(body).toEqual({});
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

async function boot(overrides: Partial<Server> = {}) {
	vi.resetModules();
	const axios = (await import("axios")).default as unknown as Axios;
	const server: Server = {
		questions: [planets, primes, colours],
		session: liveSession(),
		results: new Map(),
		holdResults: new Map(),
		...overrides,
	};
	realtime.server.states.set(server.session.id, stateOf(server.session));
	serve(axios, server);
	const { createVuetify } = await import("vuetify");
	const components = await import("vuetify/components");
	const directives = await import("vuetify/directives");
	const router = (await import("../../../src/router")).default;
	const App = (await import("../../../src/App.vue")).default;

	await router.push(sessionPath);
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

function controls(scope: ParentNode = document): HTMLElement[] {
	return [...scope.querySelectorAll<HTMLElement>("button, a[href], [role=button], [role=link]")].filter((el) => !isHidden(el));
}

function names(scope: ParentNode = document): string {
	return controls(scope).map((el) => JSON.stringify(accessibleName(el))).join(", ");
}

function control(name: RegExp | string, scope: ParentNode = document): HTMLElement {
	const found = controls(scope).find((el) => (typeof name === "string" ? accessibleName(el) === name : name.test(accessibleName(el))));
	if (!found) {
		throw new Error(`no control named ${name}; have: ${names(scope)}`);
	}
	return found;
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

async function open(n: number, question: McqFixture) {
	openButton(n, question).click();
	await settle();
}

async function closeQuestion() {
	control(/^Close question$/i).click();
	await settle();
}

/** The landmark regions on the page whose accessible name mentions results. */
function resultsRegions(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("[role=region], section[aria-label], section[aria-labelledby]")]
		.filter((el) => !isHidden(el) && /results/i.test(accessibleName(el)) && el.getAttribute("role") !== "presentation");
}

/** The one region of results; fails, listing what there is, if there is not exactly one. */
function resultsRegion(): HTMLElement {
	const regions = resultsRegions();
	if (regions.length !== 1) {
		const all = [...document.querySelectorAll("[role=region], section")].map((el) => JSON.stringify(accessibleName(el).slice(0, 40)));
		throw new Error(`expected one region named for its results, found ${regions.length}; regions and sections: ${all.join(", ") || "none"}`);
	}
	return regions[0];
}

/**
 * An element's text with its text nodes joined by spaces, as a screen reader
 * reads separate elements: Vue drops the whitespace between tags.
 */
function text(el: Element): string {
	const parts: string[] = [];
	const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		parts.push(node.textContent ?? "");
	}
	return parts.join(" ").replace(/\s+/g, " ").trim();
}

function progressbars(scope: ParentNode): HTMLElement[] {
	return [...scope.querySelectorAll<HTMLElement>("[role=progressbar]")];
}

/**
 * The smallest element in the region holding the option's text and one
 * progress bar: the option's row.
 */
function optionRow(region: HTMLElement, optionText: string): HTMLElement {
	const holders = [...region.querySelectorAll<HTMLElement>("*")].filter((el) => !isHidden(el) && text(el).includes(optionText));
	const innermost = holders.find((el) => ![...el.children].some((child) => text(child).includes(optionText)));
	if (!innermost) {
		throw new Error(`"${optionText}" is not shown in the results; they say: ${text(region)}`);
	}
	for (let node: HTMLElement | null = innermost; node && region.contains(node); node = node.parentElement) {
		const bars = progressbars(node);
		if (bars.length === 1) {
			return node;
		}
		if (bars.length > 1) {
			break;
		}
	}
	throw new Error(`"${optionText}" has no progress bar of its own in the results`);
}

/** How full a progress bar is, in percent, from its ARIA values. */
function barPercent(bar: HTMLElement): number {
	const now = Number(bar.getAttribute("aria-valuenow"));
	const min = Number(bar.getAttribute("aria-valuemin") ?? 0);
	const max = Number(bar.getAttribute("aria-valuemax") ?? 100);
	expect(bar.hasAttribute("aria-valuenow"), "the bar has aria-valuenow").toBe(true);
	if (now === min) {
		return 0;
	}
	return ((now - min) / (max - min)) * 100;
}

const PERCENT = /\d+(?:\.\d+)?\s?%/g;

/** Checks one option's row: its count and percentage as text, its bar, and "Correct" with an icon on a correct option only. */
function expectOption(optionText: string, { count, percent, correct }: { count: number, percent: number, correct: boolean }) {
	const row = optionRow(resultsRegion(), optionText);
	const shown = text(row);
	const percents = (shown.match(PERCENT) ?? []).map((p) => Math.round(Number.parseFloat(p)));
	expect(percents, `${optionText}: its percentage as text in "${shown}"`).toContain(percent);
	const numbers = shown.replace(PERCENT, " ").match(/\d+/g) ?? [];
	expect(numbers, `${optionText}: its count as text in "${shown}"`).toContain(String(count));
	expect(Math.round(barPercent(progressbars(row)[0])), `${optionText}: its bar`).toBe(percent);
	if (correct) {
		expect(shown, `${optionText}: marked "Correct" in words`).toMatch(/\bCorrect\b/);
		expect(row.querySelector("i, svg, .v-icon, [class*='mdi-']"), `${optionText}: marked with an icon`).not.toBeNull();
	} else {
		expect(shown, `${optionText}: not marked "Correct"`).not.toMatch(/\bCorrect\b/);
	}
}

function expectResponseCount(phrase: string) {
	expect(text(resultsRegion())).toMatch(new RegExp(`\\b${phrase}\\b`));
}

function fetchesOf(axios: Axios, question: McqFixture): number {
	return axios.get.mock.calls.filter(([url]) => url === resultsUrl(question)).length;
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

describe("criterion 15: the open question's results on the instructor's session page", () => {
	test("opening a question fetches its results and shows each option's text, count, percentage, bar and correctness", async () => {
		const { axios, server } = await boot();
		server.results.set(planets.id, resultsOf(planets, 4, [3, 1], 4));
		expect(resultsRegions(), "no results before a question opens").toHaveLength(0);

		await open(1, planets);

		expect(fetchesOf(axios, planets)).toBeGreaterThan(0);
		expectOption("Jupiter", { count: 3, percent: 75, correct: true });
		expectOption("Mars", { count: 1, percent: 25, correct: false });
		expectResponseCount("4 responses");
	});

	test("a question already open when the page loads has its results fetched and shown", async () => {
		const results = new Map([[planets.id, resultsOf(planets, 2, [0, 1], 1)]]);
		const { axios } = await boot({ session: liveSession({ currentQuestionId: planets.id }), results });

		expect(fetchesOf(axios, planets)).toBeGreaterThan(0);
		expectOption("Jupiter", { count: 0, percent: 0, correct: true });
		expectOption("Mars", { count: 1, percent: 100, correct: false });
		expectResponseCount("1 response");
		expect(text(resultsRegion())).not.toMatch(/\b1 responses\b/);
	});

	test("with no responses yet every option shows 0 and 0%, and the count says 0 responses", async () => {
		await boot({ session: liveSession({ currentQuestionId: planets.id }) });

		expectOption("Jupiter", { count: 0, percent: 0, correct: true });
		expectOption("Mars", { count: 0, percent: 0, correct: false });
		expectResponseCount("0 responses");
	});

	test("select all that apply: each percentage is of the responses, so together they may pass 100%", async () => {
		const results = new Map([[primes.id, resultsOf(primes, 3, [2, 1, 2], 2)]]);
		await boot({ session: liveSession({ currentQuestionId: primes.id }), results });

		expectOption("Seven", { count: 2, percent: 100, correct: true });
		expectOption("Nine", { count: 1, percent: 50, correct: false });
		expectOption("Eleven", { count: 2, percent: 100, correct: true });
		expectResponseCount("2 responses");
	});

	test("a question opened elsewhere (a session:state push) has its results fetched and shown", async () => {
		const { axios, server } = await boot();
		await vi.waitFor(() => expect(watchesOf(SESSION_ID)).toBeGreaterThan(0));
		server.results.set(primes.id, resultsOf(primes, 1, [1, 0, 0], 1));

		server.session = liveSession({ currentQuestionId: primes.id, updatedAt: "2026-11-17T10:05:00.000Z" });
		realtime.server.push(stateOf(server.session));
		await settle();

		expect(fetchesOf(axios, primes)).toBeGreaterThan(0);
		expectOption("Seven", { count: 1, percent: 100, correct: true });
		expectResponseCount("1 response");
	});
});

describe("criterion 15: live updates", () => {
	test("session:results pushes for the shown question update it live, without refetching", async () => {
		const { axios } = await boot({ session: liveSession({ currentQuestionId: planets.id }) });
		await vi.waitFor(() => expect(watchesOf(SESSION_ID)).toBeGreaterThan(0));
		expectResponseCount("0 responses");
		const fetched = fetchesOf(axios, planets);

		realtime.server.pushResults(resultsOf(planets, 1, [1, 0], 1));
		await settle();
		expectOption("Jupiter", { count: 1, percent: 100, correct: true });
		expectOption("Mars", { count: 0, percent: 0, correct: false });
		expectResponseCount("1 response");

		realtime.server.pushResults(resultsOf(planets, 2, [1, 3], 4));
		await settle();
		expectOption("Jupiter", { count: 1, percent: 25, correct: true });
		expectOption("Mars", { count: 3, percent: 75, correct: false });
		expectResponseCount("4 responses");

		expect(fetchesOf(axios, planets), "the pushes were applied as they came").toBe(fetched);
		expect(axios.get.mock.calls.filter(([url]) => url === "/api/auth/me").length, "the page was not reloaded").toBe(1);
	});

	test("a push with a lower version than the results shown is ignored", async () => {
		const results = new Map([[planets.id, resultsOf(planets, 5, [3, 1], 4)]]);
		await boot({ session: liveSession({ currentQuestionId: planets.id }), results });
		await vi.waitFor(() => expect(watchesOf(SESSION_ID)).toBeGreaterThan(0));
		expectResponseCount("4 responses");

		realtime.server.pushResults(resultsOf(planets, 4, [1, 1], 2));
		await settle();
		expectOption("Jupiter", { count: 3, percent: 75, correct: true });
		expectResponseCount("4 responses");

		// Out of order: 7 arrives before 6, and 6 is then dropped.
		realtime.server.pushResults(resultsOf(planets, 7, [4, 1], 5));
		realtime.server.pushResults(resultsOf(planets, 6, [3, 2], 5));
		await settle();
		expectOption("Jupiter", { count: 4, percent: 80, correct: true });
		expectOption("Mars", { count: 1, percent: 20, correct: false });
	});

	test("a push for another question is ignored", async () => {
		const results = new Map([[planets.id, resultsOf(planets, 1, [1, 0], 1)]]);
		await boot({ session: liveSession({ currentQuestionId: planets.id }), results });
		await vi.waitFor(() => expect(watchesOf(SESSION_ID)).toBeGreaterThan(0));
		expectOption("Jupiter", { count: 1, percent: 100, correct: true });

		realtime.server.pushResults(resultsOf(primes, 9, [3, 3, 3], 3));
		await settle();

		expect(text(resultsRegion())).not.toMatch(/Seven|Nine|Eleven/);
		expectOption("Jupiter", { count: 1, percent: 100, correct: true });
		expectResponseCount("1 response");
	});

	test("results fetched before a newer push, but answered after it, do not overwrite it", async () => {
		const { axios, server } = await boot();
		await vi.waitFor(() => expect(watchesOf(SESSION_ID)).toBeGreaterThan(0));
		const slow = deferred<void>();
		server.holdResults.set(planets.id, slow.promise);
		server.results.set(planets.id, resultsOf(planets, 3, [1, 1], 2));

		await open(1, planets);
		expect(fetchesOf(axios, planets)).toBeGreaterThan(0);

		realtime.server.pushResults(resultsOf(planets, 5, [4, 2], 6));
		await settle();
		slow.resolve(undefined);
		await settle();

		expectOption("Jupiter", { count: 4, percent: 67, correct: true });
		expectOption("Mars", { count: 2, percent: 33, correct: false });
		expectResponseCount("6 responses");
	});

	test("after a dropped connection it refetches the results on rewatch and shows what it missed", async () => {
		const results = new Map([[planets.id, resultsOf(planets, 1, [1, 0], 1)]]);
		const { axios, server } = await boot({ session: liveSession({ currentQuestionId: planets.id }), results });
		await vi.waitFor(() => expect(watchesOf(SESSION_ID)).toBeGreaterThan(0));
		const watchedBefore = watchesOf(SESSION_ID);
		const fetchedBefore = fetchesOf(axios, planets);

		realtime.server.drop();
		await settle();
		// Answers arrived while the page could not hear their pushes.
		server.results.set(planets.id, resultsOf(planets, 4, [2, 2], 4));
		realtime.server.reconnect();
		await settle();

		await vi.waitFor(() => expect(watchesOf(SESSION_ID)).toBeGreaterThan(watchedBefore));
		await settle();
		expect(fetchesOf(axios, planets)).toBeGreaterThan(fetchedBefore);
		expectOption("Jupiter", { count: 2, percent: 50, correct: true });
		expectOption("Mars", { count: 2, percent: 50, correct: false });
		expectResponseCount("4 responses");
	});
});

describe("criterion 15: after the question closes", () => {
	test("its results stay visible, and still take its pushes, until another question opens; then that one's are fetched and shown", async () => {
		const { axios, server } = await boot();
		await vi.waitFor(() => expect(watchesOf(SESSION_ID)).toBeGreaterThan(0));
		server.results.set(planets.id, resultsOf(planets, 2, [2, 2], 4));
		server.results.set(colours.id, resultsOf(colours, 1, [1, 0], 1));

		await open(1, planets);
		expectOption("Jupiter", { count: 2, percent: 50, correct: true });

		await closeQuestion();
		expect(control(/^Open\b/i), "the question is closed").toBeDefined();
		expectOption("Jupiter", { count: 2, percent: 50, correct: true });
		expectOption("Mars", { count: 2, percent: 50, correct: false });
		expectResponseCount("4 responses");

		// The last answers sent before it closed are tallied after it.
		realtime.server.pushResults(resultsOf(planets, 3, [3, 2], 5));
		await settle();
		expectOption("Jupiter", { count: 3, percent: 60, correct: true });
		expectResponseCount("5 responses");

		await open(3, colours);
		expect(fetchesOf(axios, colours)).toBeGreaterThan(0);
		expect(text(resultsRegion())).not.toMatch(/Jupiter|Mars/);
		expectOption("Crimson", { count: 1, percent: 100, correct: false });
		expectOption("Teal", { count: 0, percent: 0, correct: false });
		expectResponseCount("1 response");

		// The first question's pushes no longer show.
		realtime.server.pushResults(resultsOf(planets, 8, [9, 9], 18));
		await settle();
		expect(text(resultsRegion())).not.toMatch(/Jupiter|Mars/);
		expectResponseCount("1 response");
	});
});
