import { flushPromises } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { bundledRegistry, heldEntry } from "../../bundledEntries";
import { httpError, instructor, networkError } from "../../utils";

// A minimal stand-in for socket.io-client's Socket: tests drive its events by hand.
const fake = vi.hoisted(() => {
	type Handler = (...args: any[]) => void;
	class FakeSocket {
		handlers = new Map<string, Handler[]>();
		emitted: { event: string, args: unknown[], timeout?: number }[] = [];
		connected = false;
		active = true;
		connectCalls = 0;
		disconnected = false;
		constructor(public options: Record<string, unknown> | undefined) {}
		on(event: string, handler: Handler) {
			this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
			return this;
		}
		off() {
			this.handlers.clear();
			return this;
		}
		fire(event: string, ...args: unknown[]) {
			for (const handler of this.handlers.get(event) ?? []) {
				handler(...args);
			}
		}
		connect() {
			this.connectCalls++;
			return this;
		}
		disconnect() {
			this.disconnected = true;
			return this;
		}
		timeout(ms: number) {
			return { emit: (event: string, ...args: unknown[]) => this.emitted.push({ event, args, timeout: ms }) };
		}
		emit(event: string, ...args: unknown[]) {
			this.emitted.push({ event, args });
			return this;
		}
		/** Answers the latest session:watch's ack. */
		ack(error: Error | null, reply?: unknown) {
			const watch = this.emitted.filter((e) => e.event === "session:watch").at(-1);
			(watch?.args.at(-1) as Handler)(error, reply);
		}
		/** The server accepts the connection. */
		accept() {
			this.connected = true;
			this.fire("connect");
		}
	}
	const sockets: FakeSocket[] = [];
	return { FakeSocket, sockets };
});

vi.mock("socket.io-client", () => ({
	io: (options?: Record<string, unknown>) => {
		const socket = new fake.FakeSocket(options);
		fake.sockets.push(socket);
		return socket;
	},
}));

const { watchSession, WATCH_FAILED_MESSAGE, LIVE_UPDATES_UNAVAILABLE_MESSAGE, SERVICE_UNAVAILABLE } = await import("../../../src/realtime/sessionSocket");

const SESSION_ID = "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35";
const OTHER_ID = "6e0d2c3f-8b4a-4f72-8c1d-3a5b7e9f2d46";
const QUESTION_ID = "00000000-0000-4000-8000-000000000001";
const state = {
	sessionId: SESSION_ID,
	status: "live",
	currentQuestionId: QUESTION_ID,
	questionPhase: "open",
	answerRevealed: false,
	resultsShown: false,
	updatedAt: "2026-11-17T10:01:00.000Z",
	qa: { open: false, slot: false, perMinute: 5 },
};

function handlers() {
	return { onState: vi.fn(), onConnectionChange: vi.fn(), onReconnect: vi.fn(), onStopped: vi.fn() };
}

function watches(socket: InstanceType<typeof fake.FakeSocket>) {
	return socket.emitted.filter((e) => e.event === "session:watch");
}

beforeEach(() => {
	fake.sockets.length = 0;
});

afterEach(() => {
	vi.useRealTimers();
});

describe("watchSession", () => {
	test("connects to the same origin on /socket.io and watches the session once connected", () => {
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;

		expect(socket.options).toMatchObject({ path: "/socket.io", autoConnect: false });
		expect(socket.connectCalls).toBe(1);
		expect(watches(socket)).toHaveLength(0);

		socket.accept();
		expect(h.onConnectionChange).toHaveBeenLastCalledWith(true);
		expect(watches(socket)).toHaveLength(1);
		expect(watches(socket)[0].args[0]).toEqual({ sessionId: SESSION_ID });
		expect(watches(socket)[0].timeout).toBeGreaterThan(0);
		expect(h.onReconnect).not.toHaveBeenCalled();
	});

	test("passes on the state the watch acks with", () => {
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.ack(null, { ok: true, state });

		expect(h.onState).toHaveBeenCalledWith(state);
		expect(h.onStopped).not.toHaveBeenCalled();
	});

	test("a refused watch stops live updates with the server's sentence, and is not retried", () => {
		vi.useFakeTimers();
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.ack(null, { ok: false, error: "Session not found." });
		vi.advanceTimersByTime(60_000);

		expect(h.onStopped).toHaveBeenCalledWith({ reason: "error", message: "Session not found." });
		expect(h.onState).not.toHaveBeenCalled();
		expect(socket.disconnected).toBe(true);
		expect(watches(socket)).toHaveLength(1);
	});

	test("a watch refused with an unexpected error stops with the server's sentence", () => {
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.ack(null, { ok: false, error: "Something went wrong." });

		expect(h.onStopped).toHaveBeenCalledWith({ reason: "error", message: "Something went wrong." });
	});

	test("a watch refused because the sign-in ended stops as signed out", () => {
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.ack(null, { ok: false, error: "Not signed in." });

		expect(h.onStopped).toHaveBeenCalledWith({ reason: "signed-out" });
	});

	test("an ack that is not the contract's shape reports that live updates failed", () => {
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.ack(null, { ok: "yes" });
		expect(h.onStopped).toHaveBeenCalledWith({ reason: "error", message: WATCH_FAILED_MESSAGE });
		expect(h.onState).not.toHaveBeenCalled();
	});

	test("passes on pushed states for this session only, and ignores malformed ones", () => {
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.fire("session:state", { ...state, sessionId: OTHER_ID });
		socket.fire("session:state", { ...state, status: "draft" });
		socket.fire("session:state", null);
		expect(h.onState).not.toHaveBeenCalled();

		socket.fire("session:state", state);
		expect(h.onState).toHaveBeenCalledWith(state);
	});

	test("keeps only the newest state: a push older than one already passed on is dropped, an equal one is a no-op", () => {
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();
		const newer = { ...state, currentQuestionId: null, questionPhase: null, updatedAt: "2026-11-17T10:02:00.000Z" };

		socket.fire("session:state", newer);
		socket.fire("session:state", state);
		socket.fire("session:state", { ...newer });

		expect(h.onState).toHaveBeenCalledTimes(1);
		expect(h.onState).toHaveBeenCalledWith(newer);
	});

	test("compares updatedAt as instants, not as strings", () => {
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.fire("session:state", { ...state, updatedAt: "2026-11-17T10:01:00.5Z" });
		// Later as an instant, though it sorts first as a string.
		socket.fire("session:state", { ...state, currentQuestionId: null, questionPhase: null, updatedAt: "2026-11-17T10:01:00.900Z" });

		expect(h.onState).toHaveBeenCalledTimes(2);
	});

	test("an ack older than a push already passed on is dropped", () => {
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();
		const pushed = { ...state, currentQuestionId: null, questionPhase: null, updatedAt: "2026-11-17T10:02:00.000Z" };

		socket.fire("session:state", pushed);
		socket.ack(null, { ok: true, state });

		expect(h.onState).toHaveBeenCalledTimes(1);
		expect(h.onState).toHaveBeenLastCalledWith(pushed);
	});

	test("passes on session:results pushes for this session only, and ignores malformed ones", () => {
		const onResults = vi.fn();
		watchSession(SESSION_ID, { ...handlers(), onResults });
		const [socket] = fake.sockets;
		socket.accept();
		const results = { sessionId: SESSION_ID, questionId: QUESTION_ID, version: 2, responseCount: 1, type: "io.github.m-messer.engageed.mcq", options: [{ optionId: QUESTION_ID, count: 1 }] };

		socket.fire("session:results", { ...results, sessionId: OTHER_ID });
		socket.fire("session:results", { ...results, version: -1 });
		socket.fire("session:results", null);
		expect(onResults).not.toHaveBeenCalled();

		socket.fire("session:results", results);
		expect(onResults).toHaveBeenCalledWith(results);
	});

	test("passes on qa:asked and qa:withdrawn pushes the contract accepts, and ignores the rest (F18)", () => {
		const onQaAsked = vi.fn();
		const onQaWithdrawn = vi.fn();
		watchSession(SESSION_ID, { ...handlers(), onQaAsked, onQaWithdrawn });
		const [socket] = fake.sockets;
		socket.accept();
		const question = { id: OTHER_ID, text: "Why?", askedAt: "2026-11-17T10:01:05.000Z", questionId: null };

		socket.fire("qa:asked", { ...question, questionId: "not-an-id" });
		socket.fire("qa:asked", { text: "No id" });
		socket.fire("qa:withdrawn", { id: "not-an-id" });
		socket.fire("qa:withdrawn", null);
		expect(onQaAsked).not.toHaveBeenCalled();
		expect(onQaWithdrawn).not.toHaveBeenCalled();

		socket.fire("qa:asked", question);
		socket.fire("qa:withdrawn", { id: OTHER_ID });
		expect(onQaAsked).toHaveBeenCalledWith(question);
		expect(onQaWithdrawn).toHaveBeenCalledWith({ id: OTHER_ID });
	});

	test("waits for a bundled type's part before parsing a session:results push of it, then drops one its schema refuses (F18a)", async () => {
		const held = heldEntry("org.example.pushed");
		const unregister = bundledRegistry().registerBundledQuestionType(held.entry);
		try {
			const onResults = vi.fn();
			watchSession(SESSION_ID, { ...handlers(), onResults });
			const [socket] = fake.sockets;
			socket.accept();
			const results = { sessionId: SESSION_ID, questionId: QUESTION_ID, version: 2, responseCount: 1, type: "org.example.pushed", answers: [{ text: "42", count: 1 }] };

			socket.fire("session:results", { ...results, answers: 5 });
			socket.fire("session:results", results);
			await vi.waitFor(() => expect(held.attempts(), "the push asked for the type's part").toBeGreaterThan(0));
			expect(onResults, "nothing is passed on while the part loads").not.toHaveBeenCalled();
			held.succeed();

			await vi.waitFor(() => expect(onResults).toHaveBeenCalledTimes(1));
			expect(onResults).toHaveBeenCalledWith(results);
		} finally {
			unregister();
		}
	});

	test("passes nothing on from a push held for a bundled type's part once the watch has stopped (F18a review)", async () => {
		const held = heldEntry("org.example.pushed");
		const unregister = bundledRegistry().registerBundledQuestionType(held.entry);
		try {
			const onResults = vi.fn();
			const stop = watchSession(SESSION_ID, { ...handlers(), onResults });
			const [socket] = fake.sockets;
			socket.accept();
			const results = { sessionId: SESSION_ID, questionId: QUESTION_ID, version: 2, responseCount: 1, type: "org.example.pushed", answers: [{ text: "42", count: 1 }] };

			socket.fire("session:results", results);
			await vi.waitFor(() => expect(held.attempts(), "the push asked for the type's part").toBeGreaterThan(0));
			stop();
			held.succeed();
			await flushPromises();
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(onResults, "a stopped watch passes on nothing").not.toHaveBeenCalled();
		} finally {
			unregister();
		}
	});

	test("passes on a session:results push of a type this app does not have, parsed as an envelope (B7, ADR-015)", () => {
		const onResults = vi.fn();
		watchSession(SESSION_ID, { ...handlers(), onResults });
		const [socket] = fake.sockets;
		socket.accept();
		const results = { sessionId: SESSION_ID, questionId: QUESTION_ID, version: 2, responseCount: 1, type: "org.example.hologram", beams: [1] };

		socket.fire("session:results", { ...results, responseCount: -1 });
		expect(onResults).not.toHaveBeenCalled();

		socket.fire("session:results", results);
		expect(onResults).toHaveBeenCalledWith(results);
	});

	test("says each time a watch succeeds, so the caller can fetch what it may have missed before joining", () => {
		const onWatched = vi.fn();
		watchSession(SESSION_ID, { ...handlers(), onWatched });
		const [socket] = fake.sockets;
		socket.accept();
		expect(onWatched).not.toHaveBeenCalled();

		socket.ack(null, { ok: true, state });
		expect(onWatched).toHaveBeenCalledTimes(1);

		socket.fire("disconnect", "transport close");
		socket.accept();
		socket.ack(null, { ok: true, state });
		expect(onWatched).toHaveBeenCalledTimes(2);

		socket.accept();
		socket.ack(null, { ok: false, error: "Session not found." });
		expect(onWatched).toHaveBeenCalledTimes(2);
	});

	test("a dropped connection is reported, and on reconnect it rewatches and asks for a refresh", () => {
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.fire("disconnect", "transport close");
		expect(h.onConnectionChange).toHaveBeenLastCalledWith(false);
		expect(socket.connectCalls).toBe(1);

		socket.accept();
		expect(h.onConnectionChange).toHaveBeenLastCalledWith(true);
		expect(h.onReconnect).toHaveBeenCalledTimes(1);
		expect(watches(socket)).toHaveLength(2);
	});

	test("reconnects by hand when the server closed the connection, which socket.io-client does not retry", () => {
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.fire("disconnect", "io server disconnect");

		expect(socket.connectCalls).toBe(2);
	});

	test("a failed transport is reported as lost and left to socket.io-client to retry", () => {
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;

		socket.fire("connect_error", new Error("xhr poll error"));

		expect(h.onConnectionChange).toHaveBeenLastCalledWith(false);
		expect(h.onStopped).not.toHaveBeenCalled();
		expect(socket.disconnected).toBe(false);
	});

	test("a handshake refused because the instructor is signed out stops live updates for good", () => {
		vi.useFakeTimers();
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;

		socket.active = false;
		socket.fire("connect_error", new Error("Not signed in."));
		vi.advanceTimersByTime(60_000);

		expect(h.onStopped).toHaveBeenCalledWith({ reason: "signed-out" });
		expect(socket.connectCalls).toBe(1);
		expect(socket.disconnected).toBe(true);
	});

	test("a handshake refused for another reason stops, saying live updates are unavailable", () => {
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;

		socket.active = false;
		socket.fire("connect_error", new Error("Something went wrong."));

		expect(h.onStopped).toHaveBeenCalledWith({ reason: "error", message: LIVE_UPDATES_UNAVAILABLE_MESSAGE });
	});

	test("stopping disconnects and nothing more is passed on", () => {
		const h = handlers();
		const stop = watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		stop();
		socket.ack(null, { ok: true, state });

		expect(socket.disconnected).toBe(true);
		expect(h.onState).not.toHaveBeenCalled();
	});
});

describe("watchSession: retrying while the service is unavailable", () => {
	/** The server's middleware refuses the handshake: socket.io-client does not retry that by itself. */
	function refuse(socket: InstanceType<typeof fake.FakeSocket>, message: string) {
		socket.active = false;
		socket.fire("connect_error", new Error(message));
	}

	test("mirrors the API's sentence", () => {
		expect(SERVICE_UNAVAILABLE).toBe("The service is unavailable. Try again shortly.");
	});

	test("a handshake refused because the service is unavailable is retried after 1s, 2s, 5s, then every 10s", () => {
		vi.useFakeTimers();
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;

		for (const delay of [1000, 2000, 5000, 10_000, 10_000]) {
			const before = socket.connectCalls;
			refuse(socket, SERVICE_UNAVAILABLE);
			vi.advanceTimersByTime(delay - 1);
			expect(socket.connectCalls).toBe(before);
			vi.advanceTimersByTime(1);
			expect(socket.connectCalls).toBe(before + 1);
		}
		expect(h.onConnectionChange).toHaveBeenLastCalledWith(false);
		expect(h.onStopped).not.toHaveBeenCalled();
	});

	test("a watch refused because the service is unavailable is retried, and a success starts the backoff again", () => {
		vi.useFakeTimers();
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.ack(null, { ok: false, error: SERVICE_UNAVAILABLE });
		vi.advanceTimersByTime(999);
		expect(watches(socket)).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(watches(socket)).toHaveLength(2);

		socket.ack(null, { ok: false, error: SERVICE_UNAVAILABLE });
		vi.advanceTimersByTime(2000);
		expect(watches(socket)).toHaveLength(3);

		socket.ack(null, { ok: true, state });
		expect(h.onState).toHaveBeenCalledWith(state);
		socket.fire("connect");
		socket.ack(null, { ok: false, error: SERVICE_UNAVAILABLE });
		vi.advanceTimersByTime(1000);
		expect(watches(socket)).toHaveLength(5);
		expect(h.onStopped).not.toHaveBeenCalled();
	});

	test("a watch whose ack times out is retried too", () => {
		vi.useFakeTimers();
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.ack(new Error("operation has timed out"));
		vi.advanceTimersByTime(1000);

		expect(watches(socket)).toHaveLength(2);
		expect(h.onStopped).not.toHaveBeenCalled();
	});

	test("a retried watch waits for the connection: the connect handler watches again", () => {
		vi.useFakeTimers();
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.ack(null, { ok: false, error: SERVICE_UNAVAILABLE });
		socket.connected = false;
		socket.fire("disconnect", "transport close");
		vi.advanceTimersByTime(1000);
		expect(watches(socket)).toHaveLength(1);

		socket.accept();
		expect(watches(socket)).toHaveLength(2);
	});

	test("stopping cancels a pending retry", () => {
		vi.useFakeTimers();
		const stop = watchSession(SESSION_ID, handlers());
		const [socket] = fake.sockets;
		refuse(socket, SERVICE_UNAVAILABLE);

		stop();
		vi.advanceTimersByTime(60_000);

		expect(socket.connectCalls).toBe(1);
	});
});

describe("watchSession: signed out elsewhere", () => {
	const mockedAxios = axios as unknown as { get: ReturnType<typeof vi.fn> };

	test("after the server disconnects it (as on logout), a reconnect refused as signed out stops", () => {
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.connected = false;
		socket.fire("disconnect", "io server disconnect");
		expect(socket.connectCalls).toBe(2);
		socket.active = false;
		socket.fire("connect_error", new Error("Not signed in."));

		expect(h.onStopped).toHaveBeenCalledWith({ reason: "signed-out" });
	});

	test("a failed transport asks whether the instructor is still signed in, and stops when not", async () => {
		mockedAxios.get.mockRejectedValueOnce(httpError(401, { error: "Not signed in." }));
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;

		// A handshake without a session cookie may be refused before Socket.IO sees it.
		socket.fire("connect_error", new Error("xhr poll error"));

		await vi.waitFor(() => expect(h.onStopped).toHaveBeenCalledWith({ reason: "signed-out" }));
		expect(mockedAxios.get).toHaveBeenCalledWith("/api/auth/me", expect.anything());
		expect(socket.disconnected).toBe(true);
	});

	test("a failed transport while still signed in, or when that cannot be told, keeps retrying", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { user: instructor } });
		mockedAxios.get.mockRejectedValueOnce(networkError());
		const h = handlers();
		watchSession(SESSION_ID, h);
		const [socket] = fake.sockets;

		socket.fire("connect_error", new Error("xhr poll error"));
		await vi.waitFor(() => expect(mockedAxios.get).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 0));
		socket.fire("connect_error", new Error("xhr poll error"));
		await vi.waitFor(() => expect(mockedAxios.get).toHaveBeenCalledTimes(2));
		await new Promise((resolve) => setTimeout(resolve, 0));

		expect(h.onStopped).not.toHaveBeenCalled();
		expect(socket.disconnected).toBe(false);
	});

	test("asks at most once at a time", async () => {
		mockedAxios.get.mockReturnValueOnce(new Promise(() => undefined));
		watchSession(SESSION_ID, handlers());
		const [socket] = fake.sockets;

		socket.fire("connect_error", new Error("xhr poll error"));
		socket.fire("connect_error", new Error("xhr poll error"));

		expect(mockedAxios.get).toHaveBeenCalledTimes(1);
	});
});
