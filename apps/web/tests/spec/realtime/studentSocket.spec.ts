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
			for (const handler of this.handlers.get(event) ?? []) handler(...args);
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
const { SERVICE_UNAVAILABLE } = await import("../../../src/realtime/sessionSocket");

const SESSION_ID = "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35";
const state = { sessionId: SESSION_ID, status: "live", currentQuestionId: null, updatedAt: "2026-11-19T10:00:00.000Z" };
const ended = { ...state, status: "ended", updatedAt: "2026-11-19T10:05:00.000Z" };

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

	test("never asks whether an instructor is signed in when the transport fails", () => {
		watchAsStudent(SESSION_ID, handlers());
		const [socket] = fake.sockets;

		socket.fire("connect_error", new Error("xhr poll error"));

		expect((axios as unknown as { get: ReturnType<typeof vi.fn> }).get).not.toHaveBeenCalled();
	});
});
