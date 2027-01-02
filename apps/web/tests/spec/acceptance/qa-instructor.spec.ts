import { QA_TYPE } from "@engageed/plugin-qa/descriptor";
import { type QaQuestion, setSessionQaRequestSchema } from "@engageed/shared";
import type { WebQuestionPlugin } from "@engageed/plugin-sdk/web";
import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h } from "vue";
import { registerQuestionType } from "../../../src/question-types";
import { resetAuth, setUser } from "../../../src/stores/auth";
import { fakeWebPlugin, instructorComponents } from "../../fakePlugins";
import { accessibleName, click, mcqQuestion, type MockedAxios, mountRoute, settle, stubVisualViewport, type, uuid, week3 } from "../../questions";
import { deferred, httpError, instructor } from "../../utils";

// Acceptance tests for F18 "Q&A, audience questions", slice web-instructor:
// criteria 1, 3 and 7 as the instructor meets them in the browser, and 9 for
// the instructor's pages, written from the acceptance criteria and
// packages/shared/src/qa.ts before any implementation.
//
// The live session page and the review page are mounted on the real router,
// and only the two network boundaries are faked: axios (vitest.setup.ts) and
// the `socket.io-client` package, whose `io()` returns a fake socket driven by
// a fake server below. The pages must use the contract: `PUT` and `GET
// /api/sessions/:sessionId/qa`, the `qa` of the session and of `session:state`,
// and the instructor room's `qa:asked` and `qa:withdrawn`. Controls are found
// by role and accessible name, so the tests say nothing of how the page is
// built. A Q&A slot is known by its loaded web plugin's
// `shared.audienceQuestions`, never by its type: the slot tests run with the
// bundled slot and with a third-party slot type registered here.
//
// The names and sentences this slice settles:
// - A region named "Q&A" on the live session page, holding a switch (a
//   checkbox or an element with the switch role) named "Let students ask
//   questions" and a field named "Questions a minute per student".
// - A region named "Questions from students": one list item per group of
//   `groupQaQuestions`, most asked first, holding the group's text and, when
//   more than one student asked it, "Asked by N students". Inside it, one
//   status region whose text is the total, "N questions" ("1 question"),
//   which is how new questions are announced: a burst changes one count.
// - A slot's results (the live page's "Results" region, and the slot's panel
//   on the review page) show that slot's groups as list items, in the same
//   words, in place of the plugin's results view.

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

type QaSettings = { enabled: boolean; perMinute: number };
type QaState = { open: boolean; slot: boolean; perMinute: number };

type State = {
	sessionId: string
	status: "live" | "ended"
	currentQuestionId: string | null
	questionPhase: "open" | "closed" | null
	answerRevealed: boolean
	resultsShown: boolean
	updatedAt: string
	qa: QaState
};

/**
 * A fake Socket.IO server and client, as in responses-results.spec.ts.
 * Sockets connect asynchronously, buffer emits until connected, lose their
 * rooms when the connection drops, and answer `session:watch` from
 * `server.states` with the contract's ack, joining the session's rooms, the
 * instructor room among them. `toInstructors` plays the API's emits to the
 * instructor room.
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
				this.handlers.set(event, (this.handlers.get(event) ?? []).filter((candidate) => candidate !== handler));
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
		states: new Map<string, { sessionId: string }>(),
		/** Sends session:state to every connected socket watching the session. */
		push(state: { sessionId: string }) {
			server.states.set(state.sessionId, state);
			for (const socket of server.sockets) {
				if (socket.connected && socket.rooms.has(state.sessionId)) {
					socket.fire("session:state", structuredClone(state));
				}
			}
		},
		/** Sends an event to every connected socket in the session's instructor room. */
		toInstructors(sessionId: string, event: string, payload: unknown) {
			for (const socket of server.sockets) {
				if (socket.connected && socket.rooms.has(`${sessionId}:instructor`)) {
					socket.fire(event, structuredClone(payload));
				}
			}
		},
		/** Whether any connected socket is in the session's instructor room. */
		watching(sessionId: string) {
			return server.sockets.some((socket) => socket.connected && socket.rooms.has(`${sessionId}:instructor`));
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
			const id = (payload as { sessionId?: unknown } | null)?.sessionId;
			const state = typeof id === "string" ? server.states.get(id) : undefined;
			if (state) {
				socket.rooms.add(state.sessionId);
				socket.rooms.add(`${state.sessionId}:instructor`);
			}
			const reply = state ? { ok: true, state: structuredClone(state) } : { ok: false, error: "Session not found." };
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
		const given = (typeof url === "object" ? url : options) as { autoConnect?: boolean } | undefined;
		if (given?.autoConnect !== false) {
			socket.connect();
		}
		return socket;
	};
	return { io, connect: io, default: io };
});

const mockedAxios = axios as unknown as MockedAxios;

const SESSION_ID = "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35";
const SESSION = `/api/sessions/${SESSION_ID}`;
const QA_URL = `${SESSION}/qa`;
const SESSION_PAGE = `/sessions/${SESSION_ID}`;
const REVIEW_PAGE = `/sessions/${SESSION_ID}/review`;
const COLLECTION = `/api/collections/${week3.id}`;
const STARTED = "2026-11-19T10:00:00.000Z";

// The names and sentences of this slice.
const QA_REGION = "Q&A";
const SWITCH_NAME = "Let students ask questions";
const LIMIT_NAME = "Questions a minute per student";
const LIST_REGION = "Questions from students";
const RESULTS_REGION = "Results";
const MARKUP = "<img src=x onerror=alert(1)>";
const MATHS = "$x$";
/** What the bundled slot's own results view says, which a slot's results replace. */
const BUNDLED_SLOT_RESULTS = "The questions asked in this slot appear in the session's Q&A list.";
/** What the third-party slot's own results view says, which a slot's results replace too. */
const THIRD_PARTY_RESULTS = "The discussion plugin's own results";
const THIRD_PARTY_TYPE = "org.example.discussion";

/** The contract's message for a limit it refuses. */
function limitMessage(perMinute: number): string {
	const parsed = setSessionQaRequestSchema.safeParse({ enabled: false, perMinute });
	expect(parsed.success, `the contract refuses ${perMinute}`).toBe(false);
	return parsed.error?.issues[0]?.message ?? "";
}

/** As the API does on every change: moves a timestamp on. */
const later = (iso: string, milliseconds = 1000) => new Date(Date.parse(iso) + milliseconds).toISOString();

/** One audience question as the instructor sees it, asked `seconds` after the session started. */
function asked(n: number, text: string, seconds: number, questionId: string | null = null): QaQuestion {
	return { id: uuid(7000 + n), text, askedAt: later(STARTED, seconds * 1000), questionId };
}

const mcq = mcqQuestion(1, { prompt: "Which planet is largest?" });

/** The bundled Q&A slot, as the instructor's collection stores it: content `{}`. */
const slot = {
	...mcqQuestion(2, { prompt: "What would you like to ask about week three?" }),
	type: QA_TYPE,
	content: {},
};

/** A Q&A slot of a type this app has never seen, registered by the tests that use it. */
const thirdPartySlot = {
	...mcqQuestion(3, { prompt: "Anything unclear from the lecture?" }),
	type: THIRD_PARTY_TYPE,
	content: { answers: ["unused"] },
};

type AnyQuestion = typeof mcq | typeof slot | typeof thirdPartySlot;

// The session's questions: six asked while Q&A was on, in three groups, and
// some asked in each slot.
const examOnce = asked(1, "What is on the exam?", 1);
const skyFirst = asked(2, "Why is the sky blue?", 2);
const skyLower = asked(3, "why is the sky blue", 3);
const homeworkFirst = asked(4, "Is there homework?", 4);
const skySecond = asked(5, "Why is the sky blue?", 5);
const homeworkSecond = asked(6, "is there homework", 6);
const sessionWide = [examOnce, skyFirst, skyLower, homeworkFirst, skySecond, homeworkSecond];
const inSlotFirst = asked(11, "Can we go over question four?", 11, slot.id);
const inSlotSecond = asked(12, "can we go over question four", 12, slot.id);
const inSlotOther = asked(13, "Will the slides be online?", 13, slot.id);
const inThirdParty = asked(14, "What does the second theorem say?", 14, thirdPartySlot.id);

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
	qa: QaSettings
};

function liveSession(overrides: Partial<SessionFixture> = {}): SessionFixture {
	return {
		id: SESSION_ID,
		collectionId: week3.id,
		collectionTitle: week3.title,
		joinCode: "K7PX3M",
		status: "live",
		currentQuestionId: null,
		questionPhase: null,
		answerRevealed: false,
		resultsShown: false,
		startedAt: STARTED,
		endedAt: null,
		updatedAt: STARTED,
		qa: { enabled: false, perMinute: 5 },
		...overrides,
	};
}

function endedSession(overrides: Partial<SessionFixture> = {}): SessionFixture {
	return liveSession({ status: "ended", endedAt: later(STARTED, 3_600_000), updatedAt: later(STARTED, 3_600_000), ...overrides });
}

type Server = {
	session: SessionFixture
	questions: AnyQuestion[]
	/** The session's audience questions, as `GET …/qa` answers them. */
	qa: QaQuestion[]
	/** While set, every `GET …/qa` waits for it before answering with the list as it is then. */
	qaGate: Promise<unknown> | null
	/** When set, the next `GET …/qa` fails with it. */
	qaFailure: unknown
	/** When set, the next `PUT …/qa` fails with it. */
	putFailure: unknown
};

let server: Server;
let wrapper: VueWrapper | undefined;

function isSlot(questionId: string | null): boolean {
	return questionId === slot.id || questionId === thirdPartySlot.id;
}

/** The session's Q&A as everyone watching is told it, worked out as the API does. */
function qaStateOf(session: SessionFixture): QaState {
	if (session.status !== "live") {
		return { open: false, slot: false, perMinute: session.qa.perMinute };
	}
	const slotShown = isSlot(session.currentQuestionId);
	return {
		open: session.qa.enabled || (slotShown && session.questionPhase === "open"),
		slot: slotShown,
		perMinute: session.qa.perMinute,
	};
}

function stateOf(session: SessionFixture): State {
	return {
		sessionId: session.id,
		status: session.status,
		currentQuestionId: session.currentQuestionId,
		questionPhase: session.questionPhase,
		answerRevealed: session.answerRevealed,
		resultsShown: session.resultsShown,
		updatedAt: session.updatedAt,
		qa: qaStateOf(session),
	};
}

/** A question's results, as the API gives them: a slot has nothing to tally. */
function resultsOf(question: AnyQuestion) {
	const common = { sessionId: SESSION_ID, questionId: question.id, version: 0, responseCount: 0 };
	if (question.type === QA_TYPE) {
		return { ...common, type: QA_TYPE };
	}
	if (question.type === THIRD_PARTY_TYPE) {
		return { ...common, type: THIRD_PARTY_TYPE, answers: [] };
	}
	return { ...common, type: question.type, options: (question as typeof mcq).content.options.map((option) => ({ optionId: option.id, count: 0 })) };
}

/**
 * The fake API behind axios, following the contract. `GET …/qa` answers the
 * session's audience questions, live or ended. `PUT …/qa` takes exactly `{
 * enabled, perMinute }` (400 with the schema's message otherwise), answers 409
 * once the session has ended, and pushes the new `session:state`.
 */
function serve() {
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === "/api/auth/me") {
			return { status: 200, data: { user: instructor } };
		}
		if (url === COLLECTION) {
			return { status: 200, data: { collection: week3 } };
		}
		if (url === `${COLLECTION}/questions`) {
			return { status: 200, data: { questions: structuredClone(server.questions) } };
		}
		if (url === SESSION) {
			return { status: 200, data: { session: structuredClone(server.session) } };
		}
		if (url === QA_URL) {
			if (server.qaGate) {
				await server.qaGate;
			}
			if (server.qaFailure) {
				const failure = server.qaFailure;
				server.qaFailure = null;
				throw failure;
			}
			return { status: 200, data: { questions: structuredClone(server.qa) } };
		}
		if (url === `${SESSION}/pins`) {
			return { status: 200, data: { pins: [] } };
		}
		if (url === `${SESSION}/questions`) {
			const shown = server.questions.map((question, index) => ({
				question: structuredClone(question),
				deleted: false,
				responseCount: 0,
				unreadable: false,
				shownOrder: index + 1,
				positionWhenShown: question.position,
			}));
			return { status: 200, data: { questions: shown } };
		}
		for (const question of server.questions) {
			if (url === `${SESSION}/questions/${question.id}/results`) {
				return { status: 200, data: { results: resultsOf(question), question: structuredClone(question) } };
			}
		}
		throw httpError(404, { error: "Not found." }, url);
	});

	mockedAxios.put.mockImplementation(async (url: string, body: unknown) => {
		if (url !== QA_URL) {
			throw httpError(404, { error: "Not found." }, url);
		}
		if (server.putFailure) {
			const failure = server.putFailure;
			server.putFailure = null;
			throw failure;
		}
		const parsed = setSessionQaRequestSchema.safeParse(body);
		if (!parsed.success) {
			throw httpError(400, { error: parsed.error.issues[0]?.message ?? "Invalid request." }, url);
		}
		if (server.session.status !== "live") {
			throw httpError(409, { error: "This session has ended." }, url);
		}
		server.session = { ...server.session, qa: parsed.data, updatedAt: later(server.session.updatedAt) };
		realtime.server.push(stateOf(server.session));
		return { status: 200, data: { session: structuredClone(server.session) } };
	});
}

function newServer(overrides: Partial<Server> = {}): Server {
	return {
		session: liveSession(),
		questions: [mcq, slot],
		qa: [],
		qaGate: null,
		qaFailure: null,
		putFailure: null,
		...overrides,
	};
}

/** Opens a page of the session on `given`. */
async function openPage(given: Server, path = SESSION_PAGE) {
	server = given;
	realtime.server.states.set(SESSION_ID, stateOf(server.session));
	serve();
	wrapper = await mountRoute(path);
	await settle(10);
	if (path === SESSION_PAGE && server.session.status === "live") {
		await vi.waitFor(() => expect(realtime.server.watching(SESSION_ID), "the page watches the session").toBe(true));
		await settle();
	}
}

/** Leaves the page and opens it again on the same fake API: a reload. */
async function reload() {
	wrapper?.unmount();
	wrapper = undefined;
	document.body.innerHTML = "";
	realtime.server.sockets.length = 0;
	await openPage(server);
}

/** The session changes elsewhere: the API moves updatedAt on and pushes the new state. */
async function changeElsewhere(changes: Partial<Omit<SessionFixture, "id" | "updatedAt">>) {
	server.session = { ...server.session, ...changes, updatedAt: later(server.session.updatedAt) };
	realtime.server.push(stateOf(server.session));
	await settle();
}

/** A student asks: the API stores the question and tells the instructor room. */
async function studentAsks(question: QaQuestion) {
	server.qa = [...server.qa, question];
	realtime.server.toInstructors(SESSION_ID, "qa:asked", question);
	await settle();
}

/** A student withdraws: the API deletes the question and tells the instructor room. */
async function studentWithdraws(id: string) {
	server.qa = server.qa.filter((question) => question.id !== id);
	realtime.server.toInstructors(SESSION_ID, "qa:withdrawn", { id });
	await settle();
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

function isHidden(element: Element): boolean {
	for (let node: Element | null = element; node; node = node.parentElement) {
		if (node.getAttribute("aria-hidden") === "true") {
			return true;
		}
		if (node instanceof HTMLElement && (node.style.display === "none" || node.hidden)) {
			return true;
		}
	}
	return false;
}

function nameOf(element: Element): string {
	return squash(accessibleName(element));
}

/** The regions with this accessible name: sections and elements with the region role that are named. */
function regionsNamed(name: string): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("section, [role=region]")].filter((element) => {
		const named = element.hasAttribute("aria-labelledby") || element.hasAttribute("aria-label");
		return named && !isHidden(element) && nameOf(element) === name;
	});
}

function region(name: string): HTMLElement {
	const found = regionsNamed(name);
	expect(found, `one region named "${name}"`).toHaveLength(1);
	return found[0];
}

/** The switch named "Let students ask questions": a checkbox, or an element with the switch role. */
function qaSwitch(): HTMLInputElement {
	const found = [...document.querySelectorAll<HTMLInputElement>("input[type=checkbox], [role=switch]")]
		.filter((element) => !isHidden(element) && nameOf(element) === SWITCH_NAME);
	expect(found, `one switch named "${SWITCH_NAME}"`).toHaveLength(1);
	return found[0];
}

function isOn(control: HTMLInputElement): boolean {
	if (control instanceof HTMLInputElement) {
		return control.checked;
	}
	return (control as HTMLElement).getAttribute("aria-checked") === "true";
}

/** The field named "Questions a minute per student". */
function limitField(): HTMLInputElement {
	const found = [...document.querySelectorAll<HTMLInputElement>("input")]
		.filter((element) => !isHidden(element) && element.type !== "checkbox" && nameOf(element) === LIMIT_NAME);
	expect(found, `one field named "${LIMIT_NAME}"`).toHaveLength(1);
	return found[0];
}

/** Sets the limit as someone typing it and leaving the field does. */
async function enterLimit(value: string) {
	const field = limitField();
	field.focus();
	field.value = value;
	field.dispatchEvent(new Event("input", { bubbles: true }));
	field.dispatchEvent(new Event("change", { bubbles: true }));
	field.blur();
	await settle();
}

function qaPuts(): unknown[][] {
	return mockedAxios.put.mock.calls.filter(([url]) => url === QA_URL);
}

function qaReads(): unknown[][] {
	return mockedAxios.get.mock.calls.filter(([url]) => url === QA_URL);
}

/** The list items of a region, in order, as their text. */
function itemsIn(scope: HTMLElement): string[] {
	return [...scope.querySelectorAll<HTMLElement>("li, [role=listitem]")].filter((item) => !isHidden(item)).map((item) => squash(item.textContent));
}

/** The items of "Questions from students". */
function listItems(): string[] {
	return itemsIn(region(LIST_REGION));
}

/** The status regions inside a region, whose text is its count. */
function statusesIn(scope: HTMLElement): HTMLElement[] {
	return [...scope.querySelectorAll<HTMLElement>("[role=status], output")];
}

/** The count "Questions from students" announces. */
function announcedCount(): string {
	const statuses = statusesIn(region(LIST_REGION));
	expect(statuses, "one status region in the list, holding its count").toHaveLength(1);
	return squash(statuses[0].textContent);
}

function pageText(): string {
	return squash(document.body.textContent);
}

function alertTexts(): string[] {
	return [...document.querySelectorAll("[role=alert]")].map((element) => squash(element.textContent));
}

/** Checks a list of groups against what `groupQaQuestions` makes of the questions, in the page's words. */
function expectGroups(items: string[], groups: { text: string; count: number }[]) {
	expect(items, `the groups, in order: ${JSON.stringify(items)}`).toHaveLength(groups.length);
	groups.forEach((group, index) => {
		expect(items[index]).toContain(group.text);
		if (group.count > 1) {
			expect(items[index]).toContain(`Asked by ${group.count} students`);
		} else {
			expect(items[index]).not.toContain("Asked by");
		}
	});
}

/** The three groups of `sessionWide`, most asked first. */
const SESSION_WIDE_GROUPS = [
	{ text: "Why is the sky blue?", count: 3 },
	{ text: "Is there homework?", count: 2 },
	{ text: "What is on the exam?", count: 1 },
];

/** A results view that says it is the third-party plugin's own, which a slot's results must replace. */
const ThirdPartyResults = defineComponent({ name: "ThirdPartyResults", setup: () => () => h("p", THIRD_PARTY_RESULTS) });

/** Registers the third-party slot type: a web plugin whose shared part says it collects audience questions. */
function registerThirdPartySlot(): () => void {
	const plugin = fakeWebPlugin(THIRD_PARTY_TYPE, { loadInstructorComponents: async () => instructorComponents({ results: ThirdPartyResults }) }, "Discussion");
	const slotPlugin = { ...plugin, shared: { ...plugin.shared, audienceQuestions: true } } as unknown as WebQuestionPlugin;
	return registerQuestionType(slotPlugin);
}

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
	realtime.server.reset();
	mockedAxios.get.mockReset();
	mockedAxios.put.mockReset();
	mockedAxios.post.mockReset();
	mockedAxios.delete.mockReset();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("the live session page: switching Q&A on and setting its limit (criterion 1)", () => {
	test("a region named Q&A holds the switch, off, and the limit, 5, for a new session", async () => {
		await openPage(newServer());

		const qa = region(QA_REGION);
		expect(qa.contains(qaSwitch()), "the switch is in the Q&A region").toBe(true);
		expect(qa.contains(limitField()), "the limit is in the Q&A region").toBe(true);
		expect(isOn(qaSwitch())).toBe(false);
		expect(limitField().value).toBe("5");
	});

	test("the switch and the limit are native controls that take focus from the keyboard", async () => {
		await openPage(newServer());

		const control = qaSwitch();
		expect(control.tagName === "INPUT" || control.getAttribute("tabindex") === "0").toBe(true);
		expect(control.getAttribute("tabindex")).not.toBe("-1");
		control.focus();
		expect(document.activeElement).toBe(control);
		expect(limitField().getAttribute("tabindex")).not.toBe("-1");
	});

	test("switching on saves at once: PUT …/qa with { enabled: true, perMinute } as JSON, and the switch stays on", async () => {
		await openPage(newServer());

		await click(qaSwitch());

		expect(qaPuts()).toHaveLength(1);
		const [, body, config] = qaPuts()[0];
		expect(body).toStrictEqual({ enabled: true, perMinute: 5 });
		expect(config).toEqual(expect.objectContaining({ headers: expect.objectContaining({ "Content-Type": "application/json" }) }));
		expect(isOn(qaSwitch())).toBe(true);
	});

	test("switching off again saves { enabled: false } and keeps the limit", async () => {
		await openPage(newServer({ session: liveSession({ qa: { enabled: true, perMinute: 7 } }) }));
		expect(isOn(qaSwitch())).toBe(true);

		await click(qaSwitch());

		expect(qaPuts().map(([, body]) => body)).toStrictEqual([{ enabled: false, perMinute: 7 }]);
		expect(isOn(qaSwitch())).toBe(false);
	});

	test("a new limit saves once when the field changes and loses focus, with the switch as it is", async () => {
		await openPage(newServer({ session: liveSession({ qa: { enabled: true, perMinute: 5 } }) }));

		await enterLimit("12");

		expect(qaPuts().map(([, body]) => body)).toStrictEqual([{ enabled: true, perMinute: 12 }]);
		expect(limitField().value).toBe("12");
	});

	test.each([1, 30])("a limit of %i, at the edge of the range, is saved", async (limit) => {
		await openPage(newServer());

		await enterLimit(String(limit));

		expect(qaPuts().map(([, body]) => body)).toStrictEqual([{ enabled: false, perMinute: limit }]);
	});

	test("leaving the field with the limit unchanged sends nothing", async () => {
		await openPage(newServer());

		await enterLimit("5");

		expect(qaPuts()).toHaveLength(0);
	});

	test.each(["0", "31", "2.5"])("a limit of %s shows the contract's message and sends nothing", async (value) => {
		await openPage(newServer());

		await enterLimit(value);

		expect(qaPuts()).toHaveLength(0);
		const message = limitMessage(Number(value));
		expect(message).not.toBe("");
		expect(pageText()).toContain(message);
	});

	test("after a reload the page shows the session's saved qa", async () => {
		await openPage(newServer());
		await click(qaSwitch());
		await enterLimit("9");
		expect(server.session.qa).toStrictEqual({ enabled: true, perMinute: 9 });

		await reload();

		expect(isOn(qaSwitch())).toBe(true);
		expect(limitField().value).toBe("9");
	});

	test("a change made elsewhere arrives in session:state and the controls follow it", async () => {
		await openPage(newServer());

		await changeElsewhere({ qa: { enabled: true, perMinute: 9 } });

		expect(isOn(qaSwitch())).toBe(true);
		expect(limitField().value).toBe("9");

		await changeElsewhere({ qa: { enabled: false, perMinute: 3 } });

		expect(isOn(qaSwitch())).toBe(false);
		expect(limitField().value).toBe("3");
	});

	test("a failed save shows the API's message in an alert and the switch shows what is saved", async () => {
		await openPage(newServer());
		server.putFailure = httpError(503, { error: "Service temporarily unavailable. Try again shortly." }, QA_URL);

		await click(qaSwitch());

		expect(alertTexts().some((text) => text.includes("Service temporarily unavailable. Try again shortly."))).toBe(true);
		expect(isOn(qaSwitch())).toBe(false);
	});

	test("a 409 because the session ended elsewhere shows its message in an alert", async () => {
		await openPage(newServer());
		server.putFailure = httpError(409, { error: "This session has ended." }, QA_URL);

		await click(qaSwitch());

		expect(alertTexts().some((text) => text.includes("This session has ended."))).toBe(true);
	});

	test("both controls are disabled once the session ends", async () => {
		await openPage(newServer({ session: liveSession({ qa: { enabled: true, perMinute: 5 } }) }));

		await changeElsewhere({ status: "ended", endedAt: later(STARTED, 60_000), currentQuestionId: null, questionPhase: null });

		expect(qaSwitch().disabled).toBe(true);
		expect(limitField().disabled).toBe(true);
	});

	test("both controls are disabled on an ended session's page, and show what it had", async () => {
		await openPage(newServer({ session: endedSession({ qa: { enabled: true, perMinute: 8 } }) }));

		expect(qaSwitch().disabled).toBe(true);
		expect(isOn(qaSwitch())).toBe(true);
		expect(limitField().disabled).toBe(true);
		expect(limitField().value).toBe("8");
		expect(qaPuts()).toHaveLength(0);
	});
});

describe("the live session page: the questions from students (criterion 7)", () => {
	test("the list reads GET …/qa and shows its groups, most asked first, with how many asked each in words", async () => {
		await openPage(newServer({ session: liveSession({ qa: { enabled: true, perMinute: 5 } }), qa: sessionWide }));

		expect(qaReads().length).toBeGreaterThan(0);
		expectGroups(listItems(), SESSION_WIDE_GROUPS);
	});

	test("the list shows its total in a status region, which is how new questions are announced", async () => {
		await openPage(newServer({ session: liveSession({ qa: { enabled: true, perMinute: 5 } }), qa: sessionWide }));

		expect(announcedCount()).toBe("6 questions");
		const status = statusesIn(region(LIST_REGION))[0];
		expect(status.getAttribute("aria-live")).not.toBe("assertive");
	});

	test("a question asked arrives over qa:asked and joins its group, and the count goes up", async () => {
		await openPage(newServer({ session: liveSession({ qa: { enabled: true, perMinute: 5 } }), qa: sessionWide }));

		await studentAsks(asked(21, "WHAT IS ON THE EXAM", 21));
		await studentAsks(asked(22, "What is on the exam?", 22));

		expectGroups(listItems(), [
			{ text: "What is on the exam?", count: 3 },
			{ text: "Why is the sky blue?", count: 3 },
			{ text: "Is there homework?", count: 2 },
		]);
		expect(announcedCount()).toBe("8 questions");
	});

	test("a single question reads 1 question", async () => {
		await openPage(newServer({ session: liveSession({ qa: { enabled: true, perMinute: 5 } }) }));

		await studentAsks(asked(21, "Where are the notes?", 21));

		expectGroups(listItems(), [{ text: "Where are the notes?", count: 1 }]);
		expect(announcedCount()).toBe("1 question");
	});

	test("a question withdrawn goes over qa:withdrawn, and its group shrinks or goes", async () => {
		await openPage(newServer({ session: liveSession({ qa: { enabled: true, perMinute: 5 } }), qa: sessionWide }));

		await studentWithdraws(examOnce.id);
		await studentWithdraws(homeworkSecond.id);

		expectGroups(listItems(), [
			{ text: "Why is the sky blue?", count: 3 },
			{ text: "Is there homework?", count: 1 },
		]);
		expect(pageText()).not.toContain("What is on the exam?");
		expect(announcedCount()).toBe("4 questions");
	});

	test("a burst of questions changes the one count, and the status says only the count", async () => {
		await openPage(newServer({ session: liveSession({ qa: { enabled: true, perMinute: 5 } }) }));
		const burst = [1, 2, 3, 4, 5].map((n) => asked(30 + n, `Burst question ${n}`, 30 + n));

		for (const question of burst) {
			server.qa = [...server.qa, question];
			realtime.server.toInstructors(SESSION_ID, "qa:asked", question);
		}
		await settle();

		expect(listItems()).toHaveLength(5);
		expect(announcedCount()).toBe("5 questions");
		const live = region(LIST_REGION).querySelectorAll("[aria-live], [role=status], [role=alert], [role=log], output");
		expect(live, "the count is the list's only live region").toHaveLength(1);
	});

	test("the same question pushed twice is counted once", async () => {
		await openPage(newServer({ session: liveSession({ qa: { enabled: true, perMinute: 5 } }), qa: sessionWide }));

		realtime.server.toInstructors(SESSION_ID, "qa:asked", examOnce);
		await settle();

		expectGroups(listItems(), SESSION_WIDE_GROUPS);
		expect(announcedCount()).toBe("6 questions");
	});

	test("a push that is not the contract's, or withdraws a question never seen, changes nothing", async () => {
		await openPage(newServer({ session: liveSession({ qa: { enabled: true, perMinute: 5 } }), qa: sessionWide }));

		realtime.server.toInstructors(SESSION_ID, "qa:asked", { text: "No id or time" });
		realtime.server.toInstructors(SESSION_ID, "qa:withdrawn", { id: uuid(9999) });
		realtime.server.toInstructors(SESSION_ID, "qa:withdrawn", { id: "not-an-id" });
		await settle();

		expectGroups(listItems(), SESSION_WIDE_GROUPS);
		expect(pageText()).not.toContain("No id or time");
	});

	test("pushes that arrive while the list is loading lay over it by id: a withdrawal stays withdrawn", async () => {
		const gate = deferred<void>();
		const late = asked(40, "Arrived during the load", 40);
		const given = newServer({ session: liveSession({ qa: { enabled: true, perMinute: 5 } }), qa: sessionWide, qaGate: gate.promise });
		server = given;
		realtime.server.states.set(SESSION_ID, stateOf(given.session));
		serve();
		wrapper = await mountRoute(SESSION_PAGE);
		await vi.waitFor(() => expect(realtime.server.watching(SESSION_ID), "the page watches the session").toBe(true));
		await settle();

		// The API's list was read before these happened, so it still holds the withdrawn one and lacks the new one.
		realtime.server.toInstructors(SESSION_ID, "qa:withdrawn", { id: examOnce.id });
		realtime.server.toInstructors(SESSION_ID, "qa:asked", late);
		await settle();
		server.qaGate = null;
		gate.resolve(undefined);
		await settle(10);

		const items = listItems();
		expect(items.some((item) => item.includes("What is on the exam?")), "the withdrawn question stays withdrawn").toBe(false);
		expect(items.some((item) => item.includes("Arrived during the load")), "the question pushed during the load is kept").toBe(true);
		expect(announcedCount()).toBe("6 questions");
	});

	test("after the connection drops and comes back, questions asked meanwhile show", async () => {
		await openPage(newServer({ session: liveSession({ qa: { enabled: true, perMinute: 5 } }), qa: sessionWide }));

		realtime.server.drop();
		await settle();
		server.qa = [...server.qa, asked(41, "Asked while you were offline", 41)];
		realtime.server.reconnect();
		await settle(10);

		expect(listItems().some((item) => item.includes("Asked while you were offline"))).toBe(true);
		expect(announcedCount()).toBe("7 questions");
	});

	test("a failed read of the list shows the API's message in an alert", async () => {
		await openPage(newServer({
			session: liveSession({ qa: { enabled: true, perMinute: 5 } }),
			qaFailure: httpError(503, { error: "Service temporarily unavailable. Try again shortly." }, QA_URL),
		}));

		expect(alertTexts().some((text) => text.includes("Service temporarily unavailable. Try again shortly."))).toBe(true);
	});

	test("with Q&A never on and no questions there is no list; switching on shows it, and switching off keeps it", async () => {
		await openPage(newServer());

		expect(regionsNamed(LIST_REGION)).toHaveLength(0);

		await click(qaSwitch());
		expect(regionsNamed(LIST_REGION)).toHaveLength(1);

		await click(qaSwitch());
		expect(isOn(qaSwitch())).toBe(false);
		expect(regionsNamed(LIST_REGION)).toHaveLength(1);
	});

	test("with Q&A off, a session that has questions still shows them", async () => {
		await openPage(newServer({ qa: sessionWide }));

		expectGroups(listItems(), SESSION_WIDE_GROUPS);
	});

	test("an ended session's page still lists its questions", async () => {
		await openPage(newServer({ session: endedSession({ qa: { enabled: true, perMinute: 5 } }), qa: sessionWide }));

		expectGroups(listItems(), SESSION_WIDE_GROUPS);
		expect(announcedCount()).toBe("6 questions");
	});

	test("a question of markup or maths shows literally, as plain text (criterion 9)", async () => {
		await openPage(newServer({
			session: liveSession({ qa: { enabled: true, perMinute: 5 } }),
			qa: [asked(50, MARKUP, 50), asked(51, MATHS, 51)],
		}));

		const items = listItems();
		expect(items).toHaveLength(2);
		expect(items.some((item) => item.includes(MARKUP))).toBe(true);
		expect(items.some((item) => item.includes(MATHS))).toBe(true);
		const list = region(LIST_REGION);
		expect(list.querySelector("img"), "no element is made from the markup").toBeNull();
		expect(list.querySelector(".katex, math"), "the maths is not typeset").toBeNull();
	});
});

describe("the live session page: a Q&A slot's results (criteria 3 and 7)", () => {
	const slotQuestions = [...sessionWide, inSlotFirst, inSlotSecond, inSlotOther];

	test("the bundled slot on screen shows its own questions, grouped, in its results in place of the plugin's view", async () => {
		await openPage(newServer({
			session: liveSession({ currentQuestionId: slot.id, questionPhase: "open" }),
			qa: slotQuestions,
		}));

		const results = region(RESULTS_REGION);
		expectGroups(itemsIn(results), [
			{ text: "Can we go over question four?", count: 2 },
			{ text: "Will the slides be online?", count: 1 },
		]);
		expect(squash(results.textContent)).not.toContain("Why is the sky blue?");
		expect(squash(results.textContent)).not.toContain(BUNDLED_SLOT_RESULTS);
	});

	test("a question asked in the slot arrives in its results live", async () => {
		await openPage(newServer({
			session: liveSession({ currentQuestionId: slot.id, questionPhase: "open" }),
			qa: slotQuestions,
		}));

		await studentAsks(asked(60, "Will the slides be online", 60, slot.id));
		await studentAsks(asked(61, "A question for the whole session", 61));

		const results = region(RESULTS_REGION);
		expectGroups(itemsIn(results), [
			{ text: "Can we go over question four?", count: 2 },
			{ text: "Will the slides be online?", count: 2 },
		]);
		expect(squash(results.textContent)).not.toContain("A question for the whole session");
	});

	test("opening the slot from the page shows its questions in its results", async () => {
		await openPage(newServer({ qa: slotQuestions }));

		await changeElsewhere({ currentQuestionId: slot.id, questionPhase: "open" });

		expectGroups(itemsIn(region(RESULTS_REGION)), [
			{ text: "Can we go over question four?", count: 2 },
			{ text: "Will the slides be online?", count: 1 },
		]);
	});

	test("a slot of a third-party type is known by its plugin, not its type, and shows its questions the same way", async () => {
		const unregister = registerThirdPartySlot();
		try {
			await openPage(newServer({
				session: liveSession({ currentQuestionId: thirdPartySlot.id, questionPhase: "open" }),
				questions: [mcq, slot, thirdPartySlot],
				qa: [...slotQuestions, inThirdParty],
			}));

			const results = region(RESULTS_REGION);
			expectGroups(itemsIn(results), [{ text: "What does the second theorem say?", count: 1 }]);
			expect(squash(results.textContent)).not.toContain(THIRD_PARTY_RESULTS);
			expect(squash(results.textContent)).not.toContain("Can we go over question four?");
		} finally {
			unregister();
		}
	});

	test("a question that is not a slot keeps its type's own results", async () => {
		await openPage(newServer({
			session: liveSession({ currentQuestionId: mcq.id, questionPhase: "open" }),
			qa: slotQuestions,
		}));

		const results = squash(region(RESULTS_REGION).textContent);
		expect(results).toContain("Right 1");
		expect(results).not.toContain("Can we go over question four?");
	});

	test("markup and maths asked in a slot show literally in its results (criterion 9)", async () => {
		await openPage(newServer({
			session: liveSession({ currentQuestionId: slot.id, questionPhase: "open" }),
			qa: [asked(70, MARKUP, 70, slot.id), asked(71, MATHS, 71, slot.id)],
		}));

		const results = region(RESULTS_REGION);
		const items = itemsIn(results);
		expect(items.some((item) => item.includes(MARKUP))).toBe(true);
		expect(items.some((item) => item.includes(MATHS))).toBe(true);
		expect(results.querySelector("img")).toBeNull();
		expect(results.querySelector(".katex, math")).toBeNull();
	});
});

describe("the review page: the session's questions from students (criterion 7)", () => {
	/** The expanding title button of the review panel that names question `number`. */
	function panelButton(number: number): HTMLElement {
		const found = [...document.querySelectorAll<HTMLElement>("button[aria-expanded]")]
			.find((button) => squash(button.textContent).includes(`Question ${number}`));
		expect(found, `a panel for question ${number}`).toBeDefined();
		return found!;
	}

	/** Everything of one panel: the nearest ancestor of its button that holds no other panel's button. */
	function panel(number: number): HTMLElement {
		const buttons = [...document.querySelectorAll<HTMLElement>("button[aria-expanded]")];
		let element: HTMLElement = panelButton(number);
		while (element.parentElement && buttons.filter((button) => element.parentElement!.contains(button)).length === 1) {
			element = element.parentElement;
		}
		return element;
	}

	const reviewQuestions = [...sessionWide, inSlotFirst, inSlotSecond, inSlotOther];

	test("the session-wide questions are listed under Questions from students, grouped the same way", async () => {
		await openPage(newServer({ session: endedSession({ qa: { enabled: true, perMinute: 5 } }), qa: reviewQuestions }), REVIEW_PAGE);

		expect(qaReads().length).toBeGreaterThan(0);
		const list = region(LIST_REGION);
		expectGroups(itemsIn(list), SESSION_WIDE_GROUPS);
		expect(squash(list.textContent)).not.toContain("Can we go over question four?");
	});

	test("the bundled slot's panel lists its own questions in place of the plugin's results view", async () => {
		await openPage(newServer({ session: endedSession(), qa: reviewQuestions }), REVIEW_PAGE);

		await click(panelButton(2));

		const slotPanel = panel(2);
		expectGroups(itemsIn(slotPanel), [
			{ text: "Can we go over question four?", count: 2 },
			{ text: "Will the slides be online?", count: 1 },
		]);
		expect(squash(slotPanel.textContent)).not.toContain(BUNDLED_SLOT_RESULTS);
		expect(squash(slotPanel.textContent)).not.toContain("Why is the sky blue?");
	});

	test("a third-party slot's panel lists its own questions too", async () => {
		const unregister = registerThirdPartySlot();
		try {
			await openPage(newServer({
				session: endedSession(),
				questions: [mcq, slot, thirdPartySlot],
				qa: [...reviewQuestions, inThirdParty],
			}), REVIEW_PAGE);

			await click(panelButton(3));

			const slotPanel = panel(3);
			expectGroups(itemsIn(slotPanel), [{ text: "What does the second theorem say?", count: 1 }]);
			expect(squash(slotPanel.textContent)).not.toContain(THIRD_PARTY_RESULTS);
		} finally {
			unregister();
		}
	});

	test("markup and maths show literally on the review page (criterion 9)", async () => {
		await openPage(newServer({
			session: endedSession(),
			qa: [asked(80, MARKUP, 80), asked(81, MATHS, 81), asked(82, MARKUP, 82, slot.id), asked(83, MATHS, 83, slot.id)],
		}), REVIEW_PAGE);
		await click(panelButton(2));

		const list = region(LIST_REGION);
		const slotPanel = panel(2);
		for (const scope of [list, slotPanel]) {
			const items = itemsIn(scope);
			expect(items.some((item) => item.includes(MARKUP))).toBe(true);
			expect(items.some((item) => item.includes(MATHS))).toBe(true);
			expect(scope.querySelector("img")).toBeNull();
			expect(scope.querySelector(".katex, math")).toBeNull();
		}
	});
});

describe("authoring a Q&A slot (criterion 3)", () => {
	const COLLECTION_PAGE = `/collections/${week3.id}`;
	const LIST_URL = `${COLLECTION}/questions`;

	function serveCollection(stored: AnyQuestion[]) {
		mockedAxios.get.mockImplementation(async (url: string) => {
			if (url === COLLECTION) {
				return { status: 200, data: { collection: week3 } };
			}
			if (url === LIST_URL) {
				return { status: 200, data: { questions: structuredClone(stored) } };
			}
			throw httpError(404, { error: "Not found." }, url);
		});
	}

	function buttonNamed(name: string): HTMLElement {
		const found = [...document.querySelectorAll<HTMLElement>("a, button")].filter((element) => nameOf(element) === name);
		expect(found, `one control named "${name}"`).toHaveLength(1);
		return found[0];
	}

	function promptField(): HTMLTextAreaElement {
		const found = [...document.querySelectorAll<HTMLTextAreaElement>("input, textarea:not(.v-textarea__sizer)")].filter((field) => nameOf(field) === "Question");
		expect(found, "one field named \"Question\"").toHaveLength(1);
		return found[0];
	}

	test("Add a question offers Q&A, whose editor shows the plugin's sentence under core's prompt, and saving sends content {}", async () => {
		const created = { ...slot, position: 0 };
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { question: created } });
		serveCollection([]);
		wrapper = await mountRoute(COLLECTION_PAGE);

		await click(buttonNamed("Add a question"));
		const item = [...document.querySelectorAll<HTMLElement>("a, [role=menuitem], [role=option]")].find((element) => squash(element.textContent) === "Q&A");
		expect(item, "a \"Q&A\" item in the add menu").toBeDefined();
		await click(item!);
		await vi.waitFor(() => expect(pageText()).toContain("students ask you questions instead of answering"), { timeout: 5000 });

		await type(promptField(), slot.prompt);
		await click(buttonNamed("Add question"));

		const posts = mockedAxios.post.mock.calls.filter(([url]) => url === LIST_URL);
		expect(posts).toHaveLength(1);
		const body = posts[0][1] as Record<string, unknown>;
		expect(body).toMatchObject({ type: QA_TYPE, prompt: slot.prompt });
		expect(body.content).toStrictEqual({});
	});
});
