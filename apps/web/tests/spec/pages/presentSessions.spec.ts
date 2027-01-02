import type { PresenterScreen } from "@engageed/shared";
import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetAuth } from "../../../src/stores/auth";
import { PRESENTER_JOIN_CODE, presenterScreen, stamp, stateOf } from "../../presenterFixtures";
import { uuid } from "../../questionFixtures";
import { type MockedAxios, mountRoute, settle, stubVisualViewport } from "../../questions";
import { httpError } from "../../utils";

/*
 * F19 review findings on /present (ADR-017). A projector re-paired in
 * another tab with another session carries on under the new pairing, with a
 * fresh screen and socket, and live updates that stop say so inside the
 * screen, where the projector shows it, not below it.
 *
 * Socket.IO is faked at the package boundary, as in present.spec.ts.
 */

global.ResizeObserver = require("resize-observer-polyfill");
stubVisualViewport();

const fake = vi.hoisted(() => {
	type Handler = (...args: any[]) => void;
	class FakeSocket {
		handlers = new Map<string, Handler[]>();
		emitted: { event: string, args: unknown[], timed: boolean }[] = [];
		connected = false;
		active = true;
		disconnected = false;
		/** The manager, which some clients listen to for reconnects. */
		io = { on: () => this.io, off: () => this.io };
		constructor(public options: Record<string, unknown> | undefined) {}
		on(event: string, handler: Handler) {
			this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
			return this;
		}
		once(event: string, handler: Handler) {
			return this.on(event, handler);
		}
		off(event?: string) {
			if (event === undefined) {
				this.handlers.clear();
			} else {
				this.handlers.delete(event);
			}
			return this;
		}
		removeAllListeners() {
			this.handlers.clear();
			return this;
		}
		fire(event: string, ...args: unknown[]) {
			for (const handler of this.handlers.get(event) ?? []) {
				handler(...args);
			}
		}
		connect() {
			this.disconnected = false;
			return this;
		}
		open() {
			return this.connect();
		}
		disconnect() {
			this.disconnected = true;
			this.connected = false;
			return this;
		}
		close() {
			return this.disconnect();
		}
		emit(event: string, ...args: unknown[]) {
			this.emitted.push({ event, args, timed: false });
			return this;
		}
		timeout() {
			return { emit: (event: string, ...args: unknown[]) => this.emitted.push({ event, args, timed: true }) };
		}
		accept() {
			this.connected = true;
			this.fire("connect");
		}
		drop() {
			this.connected = false;
			this.fire("disconnect", "transport close");
		}
	}
	const sockets: FakeSocket[] = [];
	return { FakeSocket, sockets };
});

vi.mock("socket.io-client", () => {
	const io = (...args: unknown[]) => {
		const options = args.find((arg) => typeof arg === "object" && arg !== null) as Record<string, unknown> | undefined;
		const socket = new fake.FakeSocket(options);
		fake.sockets.push(socket);
		return socket;
	};
	return { io, default: io };
});

vi.mock("qrcode", () => {
	const svg = "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>";
	const toString = async () => svg;
	const toDataURL = async () => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
	return { default: { toString, toDataURL }, toString, toDataURL };
});

const mockedAxios = axios as unknown as MockedAxios;

const PAGE = "/present";
const SCREEN_URL = "/api/presenters/me/screen";
const OTHER_SESSION_ID = uuid(901);
const OTHER_JOIN_CODE = "X3MK7P";
const NOT_PAIRED = { error: "This projector is not paired with a session." };

let screenReply: () => Promise<unknown>;

function replyWith(screen: PresenterScreen) {
	return async () => ({ status: 200, data: { screen } });
}

function serve() {
	mockedAxios.get.mockImplementation(async (url: string) => {
		if (url === SCREEN_URL) {
			return screenReply();
		}
		if (url === "/api/auth/me") {
			throw httpError(401, { error: "You are not signed in." }, url);
		}
		throw httpError(404, { error: "Not found." }, url);
	});
}

/** The page's text with its white space collapsed. */
function pageText(): string {
	const raw = document.body.textContent ?? "";
	return raw.split("\n").join(" ").split("\t").join(" ").split(" ").filter((part) => part !== "").join(" ");
}

function lastSocket() {
	expect(fake.sockets.length, "the page opens a socket").toBeGreaterThan(0);
	return fake.sockets.at(-1)!;
}

function watchesOn(socket: InstanceType<typeof fake.FakeSocket>) {
	return socket.emitted.filter((emitted) => emitted.event === "presenter:watch");
}

async function ackWatch(socket: InstanceType<typeof fake.FakeSocket>, reply: unknown) {
	const watch = watchesOn(socket).at(-1);
	expect(watch, "the page sends presenter:watch").toBeDefined();
	const ack = watch!.args.at(-1) as (...args: unknown[]) => void;
	if (watch!.timed) {
		ack(null, reply);
	} else {
		ack(reply);
	}
	await settle();
}

async function connectWith(screen: PresenterScreen) {
	const socket = lastSocket();
	socket.accept();
	await settle();
	await ackWatch(socket, { ok: true, screen });
	return socket;
}

const otherScreen = () => presenterScreen({ sessionId: OTHER_SESSION_ID, joinCode: OTHER_JOIN_CODE, updatedAt: stamp(0) });

let wrapper: VueWrapper | undefined;

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	fake.sockets.length = 0;
	screenReply = () => Promise.reject(httpError(401, NOT_PAIRED, SCREEN_URL));
	serve();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("a projector re-paired with another session in another tab", () => {
	test("a fetched screen of another session starts again under the new pairing, with a fresh socket", async () => {
		screenReply = replyWith(presenterScreen({ updatedAt: stamp(1) }));
		wrapper = await mountRoute(PAGE);
		const first = await connectWith(presenterScreen({ updatedAt: stamp(1) }));
		const socketsBefore = fake.sockets.length;

		screenReply = replyWith(otherScreen());
		// A state for a question this screen does not hold makes the page read its screen again.
		first.fire("session:state", stateOf(presenterScreen({ updatedAt: stamp(2) }), { currentQuestionId: uuid(77), questionPhase: "open" }));
		await settle();

		expect(first.disconnected, "the old pairing's socket is closed").toBe(true);
		expect(fake.sockets.length, "a new socket, with the new cookie").toBeGreaterThan(socketsBefore);
		expect(pageText()).toContain(OTHER_JOIN_CODE);
		expect(pageText()).not.toContain(PRESENTER_JOIN_CODE);

		const second = lastSocket();
		second.accept();
		await settle();
		expect(watchesOn(second)).toHaveLength(1);
	});

	test("a watch acked with a screen of another session starts again under the new pairing, with a fresh socket", async () => {
		screenReply = replyWith(presenterScreen({ updatedAt: stamp(1) }));
		wrapper = await mountRoute(PAGE);
		const first = await connectWith(presenterScreen({ updatedAt: stamp(1) }));
		const socketsBefore = fake.sockets.length;

		screenReply = replyWith(otherScreen());
		first.drop();
		first.accept();
		await settle();
		await ackWatch(first, { ok: true, screen: otherScreen() });

		expect(first.disconnected, "the old pairing's socket is closed").toBe(true);
		expect(fake.sockets.length, "a new socket, with the new cookie").toBeGreaterThan(socketsBefore);
		expect(pageText()).toContain(OTHER_JOIN_CODE);
		expect(pageText()).not.toContain(PRESENTER_JOIN_CODE);
	});
});

describe("live updates that stop", () => {
	test("say so in the screen's status region at its top, not after it", async () => {
		screenReply = replyWith(presenterScreen());
		wrapper = await mountRoute(PAGE);
		const socket = lastSocket();
		socket.accept();
		await settle();

		await ackWatch(socket, { ok: false, error: "Something went wrong." });

		const screen = document.querySelector(".presenter-screen");
		expect(screen, "the projector's screen is shown").not.toBeNull();
		const regions = [...screen!.querySelectorAll("[role=\"status\"]")].map((region) => region.textContent ?? "");
		expect(regions.some((text) => text.includes("Live updates have stopped. Something went wrong.")), "the sentence is in the screen's status region").toBe(true);
		expect(document.querySelector(".v-alert"), "no alert below the screen").toBeNull();
	});
});
