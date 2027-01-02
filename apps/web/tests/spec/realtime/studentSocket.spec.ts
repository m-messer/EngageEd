import axios from "axios";
import { PARTICIPANT_SOCKET_ERRORS } from "@engageed/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// A minimal stand-in for socket.io-client's Socket, as in sessionSocket.spec.ts.
const fake = vi.hoisted(() => {
	type Handler = (...args: any[]) => void;
	class FakeSocket {
		handlers = new Map<string, Handler[]>();
		emitted: { event: string, args: unknown[], timeout?: number }[] = [];
		connected = false;
		active = true;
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
			return this;
		}
		disconnect() {
			this.disconnected = true;
			return this;
		}
		timeout(ms: number) {
			return { emit: (event: string, ...args: unknown[]) => this.emitted.push({ event, args, timeout: ms }) };
		}
		/** Answers the latest watch's ack. */
		ack(error: Error | null, reply?: unknown) {
			(this.emitted.at(-1)?.args.at(-1) as Handler)(error, reply);
		}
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

const { watchAsStudent } = await import("../../../src/realtime/studentSocket");
const { SERVICE_UNAVAILABLE, WATCH_FAILED_MESSAGE } = await import("../../../src/realtime/sessionSocket");
const { httpError, networkError } = await import("../../utils");

const SESSION_ID = "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35";
const state = {
	sessionId: SESSION_ID,
	status: "live",
	currentQuestionId: null,
	questionPhase: null,
	answerRevealed: false,
	resultsShown: false,
	updatedAt: "2026-11-19T10:00:00.000Z",
	qa: { open: false, slot: false, perMinute: 5 },
};
const ended = { ...state, status: "ended", updatedAt: "2026-11-19T10:05:00.000Z" };

const OTHER_SESSION_ID = "8b2e4f6a-1c3d-4e5f-9a7b-0c2d4e6f8a1b";
const ME = "/api/participants/me";
const get = (axios as unknown as { get: ReturnType<typeof vi.fn> }).get;

/** `GET /api/participants/me` for a participant of that session. */
function participantIn(sessionId: string) {
	return {
		participant: { id: "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b", displayName: "Sam" },
		session: { ...state, sessionId, joinCode: "K7PX3M", collectionTitle: "Week 3 quiz" },
	};
}

async function flush() {
	for (let i = 0; i < 3; i++) {
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

function handlers() {
	return { onState: vi.fn(), onStopped: vi.fn() };
}

beforeEach(() => {
	fake.sockets.length = 0;
});

afterEach(() => {
	vi.useRealTimers();
});

describe("watchAsStudent", () => {
	test("sends student:watch, with only an ack, once connected and passes on the state it acks with", () => {
		const h = handlers();
		watchAsStudent(SESSION_ID, h);
		const [socket] = fake.sockets;
		expect(socket.options).toMatchObject({ path: "/socket.io", autoConnect: false });

		socket.accept();
		expect(socket.emitted.map((e) => e.event)).toEqual(["student:watch"]);
		expect(socket.emitted[0].args).toEqual([expect.any(Function)]);
		expect(socket.emitted[0].timeout).toBeGreaterThan(0);

		socket.ack(null, { ok: true, state });
		expect(h.onState).toHaveBeenCalledWith(state);
	});

	test("passes on newer pushes for its session only", () => {
		const h = handlers();
		watchAsStudent(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();
		socket.ack(null, { ok: true, state: ended });

		socket.fire("session:state", state);
		socket.fire("session:state", { ...ended, sessionId: "8b2e4f6a-1c3d-4e5f-9a7b-0c2d4e6f8a1b", updatedAt: "2026-11-19T11:00:00.000Z" });

		expect(h.onState).toHaveBeenCalledTimes(1);
		expect(h.onState).toHaveBeenCalledWith(ended);
	});

	test("watches again after the connection comes back", () => {
		const h = handlers();
		watchAsStudent(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();
		socket.fire("disconnect", "transport close");
		socket.accept();

		expect(socket.emitted.filter((e) => e.event === "student:watch")).toHaveLength(2);
	});

	test("a watch refused because the browser has not joined stops with the server's sentence", () => {
		const h = handlers();
		watchAsStudent(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.ack(null, { ok: false, error: PARTICIPANT_SOCKET_ERRORS.notJoined });

		expect(h.onStopped).toHaveBeenCalledWith({ reason: "error", message: PARTICIPANT_SOCKET_ERRORS.notJoined });
		expect(socket.disconnected).toBe(true);
	});

	test("retries with backoff while the service is unavailable", () => {
		vi.useFakeTimers();
		const h = handlers();
		watchAsStudent(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.ack(null, { ok: false, error: SERVICE_UNAVAILABLE });
		vi.advanceTimersByTime(1000);

		expect(socket.emitted.filter((e) => e.event === "student:watch")).toHaveLength(2);
		expect(h.onStopped).not.toHaveBeenCalled();
	});

	test("never asks whether an instructor is signed in when the transport fails", async () => {
		get.mockRejectedValue(networkError(ME));
		watchAsStudent(SESSION_ID, handlers());
		const [socket] = fake.sockets;

		socket.fire("connect_error", new Error("xhr poll error"));
		await flush();

		expect(get).not.toHaveBeenCalledWith("/api/auth/me", expect.anything());
	});

	test("an ack for another session stops with an error instead of following it", () => {
		const h = handlers();
		watchAsStudent(SESSION_ID, h);
		const [socket] = fake.sockets;
		socket.accept();

		socket.ack(null, { ok: true, state: { ...state, sessionId: OTHER_SESSION_ID } });

		expect(h.onState).not.toHaveBeenCalled();
		expect(h.onStopped).toHaveBeenCalledWith({ reason: "error", message: WATCH_FAILED_MESSAGE });
		expect(socket.disconnected).toBe(true);
	});

	describe("when the transport fails", () => {
		test("stops when the browser no longer holds a participant (me answers 401)", async () => {
			get.mockRejectedValue(httpError(401, { error: "You have not joined a session." }, ME));
			const h = handlers();
			watchAsStudent(SESSION_ID, h);
			const [socket] = fake.sockets;

			socket.fire("connect_error", new Error("xhr poll error"));
			await flush();

			expect(get).toHaveBeenCalledWith(ME, expect.anything());
			expect(h.onStopped).toHaveBeenCalledTimes(1);
			expect(socket.disconnected).toBe(true);
		});

		test("stops when the participant is now in another session", async () => {
			get.mockResolvedValue({ status: 200, data: participantIn(OTHER_SESSION_ID) });
			const h = handlers();
			watchAsStudent(SESSION_ID, h);
			const [socket] = fake.sockets;

			socket.fire("connect_error", new Error("xhr poll error"));
			await flush();

			expect(h.onStopped).toHaveBeenCalledTimes(1);
			expect(socket.disconnected).toBe(true);
		});

		test("keeps retrying while the participant is still in this session, or me cannot be read", async () => {
			get.mockResolvedValueOnce({ status: 200, data: participantIn(SESSION_ID) }).mockRejectedValueOnce(networkError(ME));
			const h = handlers();
			watchAsStudent(SESSION_ID, h);
			const [socket] = fake.sockets;

			socket.fire("connect_error", new Error("xhr poll error"));
			await flush();
			socket.fire("connect_error", new Error("xhr poll error"));
			await flush();

			expect(get).toHaveBeenCalledTimes(2);
			expect(h.onStopped).not.toHaveBeenCalled();
			expect(socket.disconnected).toBe(false);
		});
	});
});
