import axios from "axios";
import { PARTICIPANT_SOCKET_ERRORS, PRESENTER_SOCKET_ERRORS } from "@engageed/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { PRESENTER_SESSION_ID, presenterScreen, stamp } from "../../presenterFixtures";

// A minimal stand-in for socket.io-client's Socket, as in studentSocket.spec.ts.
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

const { watchAsPresenter } = await import("../../../src/realtime/presenterSocket");
const { LIVE_UPDATES_UNAVAILABLE_MESSAGE, SERVICE_UNAVAILABLE, WATCH_FAILED_MESSAGE } = await import("../../../src/realtime/sessionSocket");
const { httpError } = await import("../../utils");

const get = (axios as unknown as { get: ReturnType<typeof vi.fn> }).get;
const state = {
	sessionId: PRESENTER_SESSION_ID,
	status: "live",
	currentQuestionId: null,
	questionPhase: null,
	answerRevealed: false,
	resultsShown: false,
	updatedAt: stamp(1),
	qa: { open: false, slot: false, perMinute: 5 },
};

async function flush() {
	for (let round = 0; round < 3; round++) {
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

function handlers() {
	return {
		onScreen: vi.fn(),
		onState: vi.fn(),
		onResponseCount: vi.fn(),
		onResults: vi.fn(),
		onConnectionChange: vi.fn(),
		onUnpaired: vi.fn(),
		onStopped: vi.fn(),
	};
}

beforeEach(() => {
	fake.sockets.length = 0;
});

afterEach(() => {
	vi.useRealTimers();
});

describe("watchAsPresenter", () => {
	test("sends presenter:watch, with only an ack, on every connect and passes on the screen it acks with", () => {
		const watching = handlers();
		watchAsPresenter(watching);
		const [socket] = fake.sockets;
		expect(socket.options).toMatchObject({ path: "/socket.io", autoConnect: false });

		socket.accept();
		expect(watching.onConnectionChange).toHaveBeenLastCalledWith(true);
		expect(socket.emitted.map((emitted) => emitted.event)).toEqual(["presenter:watch"]);
		expect(socket.emitted[0].args).toEqual([expect.any(Function)]);
		socket.ack(null, { ok: true, screen: presenterScreen() });
		expect(watching.onScreen).toHaveBeenCalledWith(presenterScreen());

		socket.fire("disconnect", "transport close");
		expect(watching.onConnectionChange).toHaveBeenLastCalledWith(false);
		socket.accept();
		expect(socket.emitted).toHaveLength(2);
	});

	test("passes on states and answer counts that parse, and drops the rest", () => {
		const watching = handlers();
		watchAsPresenter(watching);
		const [socket] = fake.sockets;
		const count = { sessionId: PRESENTER_SESSION_ID, questionId: PRESENTER_SESSION_ID, version: 1, responseCount: 1 };

		socket.fire("session:state", state);
		socket.fire("session:state", { ...state, status: "paused" });
		socket.fire("session:responseCount", count);
		socket.fire("session:responseCount", { ...count, responseCount: -1 });

		expect(watching.onState.mock.calls).toEqual([[state]]);
		expect(watching.onResponseCount.mock.calls).toEqual([[count]]);
	});

	test("a watch refused as not paired stops, as unpaired", () => {
		const watching = handlers();
		watchAsPresenter(watching);
		const [socket] = fake.sockets;
		socket.accept();

		socket.ack(null, { ok: false, error: PRESENTER_SOCKET_ERRORS.notPaired });

		expect(watching.onUnpaired).toHaveBeenCalledTimes(1);
		expect(watching.onStopped).not.toHaveBeenCalled();
		expect(socket.disconnected).toBe(true);
	});

	test("presenter:disconnected stops, as unpaired, once", () => {
		const watching = handlers();
		watchAsPresenter(watching);
		const [socket] = fake.sockets;

		socket.fire("presenter:disconnected");
		socket.fire("presenter:disconnected");

		expect(watching.onUnpaired).toHaveBeenCalledTimes(1);
		expect(socket.disconnected).toBe(true);
	});

	test("a watch that goes unanswered, or finds the service down, is sent again after a delay", () => {
		vi.useFakeTimers();
		const watching = handlers();
		watchAsPresenter(watching);
		const [socket] = fake.sockets;
		socket.accept();

		socket.ack(new Error("operation has timed out"));
		vi.advanceTimersByTime(1000);
		expect(socket.emitted).toHaveLength(2);

		socket.ack(null, { ok: false, error: SERVICE_UNAVAILABLE });
		vi.advanceTimersByTime(2000);
		expect(socket.emitted).toHaveLength(3);
		expect(watching.onStopped).not.toHaveBeenCalled();
	});

	test("any other refusal, or a reply that is not an ack, stops with a sentence safe to show", () => {
		const first = handlers();
		watchAsPresenter(first);
		fake.sockets[0].accept();
		fake.sockets[0].ack(null, { ok: false, error: "Something went wrong." });
		expect(first.onStopped).toHaveBeenCalledWith("Something went wrong.");

		const second = handlers();
		watchAsPresenter(second);
		fake.sockets[1].accept();
		fake.sockets[1].ack(null, { ok: true, screen: { sessionId: "nope" } });
		expect(second.onStopped).toHaveBeenCalledWith(WATCH_FAILED_MESSAGE);
	});

	test("a handshake refused for want of a presenter cookie stops as unpaired; anything else unknown stops with a sentence", () => {
		const first = handlers();
		watchAsPresenter(first);
		fake.sockets[0].active = false;
		fake.sockets[0].fire("connect_error", new Error(PARTICIPANT_SOCKET_ERRORS.notJoined));
		expect(first.onUnpaired).toHaveBeenCalledTimes(1);

		const second = handlers();
		watchAsPresenter(second);
		fake.sockets[1].active = false;
		fake.sockets[1].fire("connect_error", new Error("Something else."));
		expect(second.onStopped).toHaveBeenCalledWith(LIVE_UPDATES_UNAVAILABLE_MESSAGE);
	});

	test("a failing transport asks whether the projector is still paired, and stops as unpaired on a 401", async () => {
		get.mockRejectedValueOnce(httpError(401, { error: PRESENTER_SOCKET_ERRORS.notPaired }));
		const watching = handlers();
		watchAsPresenter(watching);
		const [socket] = fake.sockets;

		socket.fire("connect_error", new Error("xhr poll error"));
		await flush();

		expect(get).toHaveBeenCalledWith("/api/presenters/me/screen", expect.anything());
		expect(watching.onUnpaired).toHaveBeenCalledTimes(1);
	});

	test("stopping closes the connection and passes nothing on after", () => {
		const watching = handlers();
		const stop = watchAsPresenter(watching);
		const [socket] = fake.sockets;

		stop();
		socket.fire("session:state", state);

		expect(socket.disconnected).toBe(true);
		expect(watching.onState).not.toHaveBeenCalled();
	});
});
