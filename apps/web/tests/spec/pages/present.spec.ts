import { INVALID_PRESENTER_CODE, pairPresenterRequestSchema, PRESENTER_CODE_MALFORMED, PRESENTER_CODE_REQUIRED, PRESENTER_SOCKET_ERRORS, type PresenterScreen } from "@engageed/shared";
import type { VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetAuth } from "../../../src/stores/auth";
import { mcqStudentView, PRESENTER_JOIN_CODE, PRESENTER_SESSION_ID, presenterScreen, screenQuestion, stamp, stateOf, storedMcq } from "../../presenterFixtures";
import { accessibleName, description, type MockedAxios, mountRoute, router, settle, stubVisualViewport, type } from "../../questions";
import { deferred, httpError, networkError } from "../../utils";

/*
 * F19, slice web-pair (ADR-017, criteria 6, 7 and 11): the paired projector's
 * page, /present. It is public and needs no sign-in. On load it asks
 * `GET /api/presenters/me/screen`: a 401 shows the pairing form, a screen
 * shows the projector, kept current through `presenter:watch`. The form
 * sends the code to `POST /api/presenters`. A disconnection (a 401 later, a
 * `presenter:watch` ack that the projector is not paired, or
 * `presenter:disconnected`) goes back to the form, saying so.
 *
 * Socket.IO is faked at the package boundary, as the socket specs do, so the
 * page may reach `presenter:watch` however it likes.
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
const PAIR_URL = "/api/presenters";
const SCREEN_URL = "/api/presenters/me/screen";
const FIELD_LABEL = "Enter the code shown on your screen";
const DISCONNECTED = "This projector was disconnected.";
const TOO_MANY_PAIRINGS = "Too many attempts to pair a projector from this network. Try again in a few minutes.";
const NOT_PAIRED = { error: "This projector is not paired with a session." };

const q1 = storedMcq(1, "What is 2 + 2?");

/** Question 1 open as students see it. */
const questionScreen = (responseCount = 0, updatedAt = stamp(1)) =>
	presenterScreen({ updatedAt, question: screenQuestion({ id: q1.id, view: mcqStudentView(q1), responseCount }) });

type Reply = () => Promise<unknown>;
let screenReply: Reply;

function replyWith(screen: PresenterScreen): Reply {
	return async () => ({ status: 200, data: { screen } });
}

const notPaired: Reply = () => Promise.reject(httpError(401, NOT_PAIRED, SCREEN_URL));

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

const screenReads = () => mockedAxios.get.mock.calls.filter(([url]) => url === SCREEN_URL).length;
const pairPosts = () => mockedAxios.post.mock.calls.filter(([url]) => url === PAIR_URL);

/** The page's text with its white space collapsed. */
function pageText(): string {
	const raw = document.body.textContent ?? "";
	return raw.split("\n").join(" ").split("\t").join(" ").split(" ").filter((part) => part !== "").join(" ");
}

/** The pairing form's code field, or null when the form is not shown. */
function codeField(): HTMLInputElement | null {
	const found = [...document.querySelectorAll<HTMLInputElement>("input")].filter((input) => accessibleName(input) === FIELD_LABEL);
	if (found.length > 1) {
		throw new Error(`expected at most one field named "${FIELD_LABEL}", found ${found.length}`);
	}
	return found[0] ?? null;
}

/** The code field; fails the test when the form is not shown. */
function theField(): HTMLInputElement {
	const field = codeField();
	if (!field) {
		throw new Error(`no field named "${FIELD_LABEL}"`);
	}
	return field;
}

/** The submit button of the code field's form. */
function submitButton(): HTMLButtonElement {
	const form = theField().closest("form");
	if (!form) {
		throw new Error("the code field is not in a form");
	}
	const button = form.querySelector<HTMLButtonElement>("button[type=\"submit\"]");
	if (!button) {
		throw new Error("the pairing form has no submit button");
	}
	return button;
}

/** Types a code and presses the form's submit button, as a person would. */
async function pairWith(code: string) {
	await type(theField(), code);
	const button = submitButton();
	button.focus();
	button.click();
	await settle();
}

function alertText(): string {
	return [...document.querySelectorAll("[role=\"alert\"]")].map((alert) => alert.textContent ?? "").join(" ");
}

/** The latest socket the page opened, failing by name when it has none. */
function lastSocket() {
	expect(fake.sockets.length, "the page opens a socket").toBeGreaterThan(0);
	return fake.sockets.at(-1)!;
}

/** The `presenter:watch` emits on a socket. */
function watchesOn(socket: InstanceType<typeof fake.FakeSocket>) {
	return socket.emitted.filter((emitted) => emitted.event === "presenter:watch");
}

/** Answers the latest `presenter:watch` on the socket with `reply`, however it was sent. */
async function ackWatch(socket: InstanceType<typeof fake.FakeSocket>, reply: unknown) {
	const watch = watchesOn(socket).at(-1);
	expect(watch, "the page sends presenter:watch").toBeDefined();
	const ack = watch!.args.at(-1) as (...args: unknown[]) => void;
	expect(typeof ack, "presenter:watch carries an ack").toBe("function");
	if (watch!.timed) {
		ack(null, reply);
	} else {
		ack(reply);
	}
	await settle();
}

/** Connects the page's latest socket and answers its watch with the screen. */
async function connectWith(screen: PresenterScreen) {
	const socket = lastSocket();
	socket.accept();
	await settle();
	await ackWatch(socket, { ok: true, screen });
	return socket;
}

let wrapper: VueWrapper | undefined;

async function openPage() {
	wrapper = await mountRoute(PAGE);
	return wrapper;
}

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	fake.sockets.length = 0;
	screenReply = notPaired;
	serve();
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("the pairing page before it is paired", () => {
	test("is public: it shows the pairing form without signing in", async () => {
		await openPage();

		expect(router.currentRoute.value.path).toBe(PAGE);
		expect(screenReads()).toBeGreaterThanOrEqual(1);
		expect(document.querySelector("h1"), "the page has a heading").not.toBeNull();
		expect(codeField()).not.toBeNull();
		expect(submitButton().disabled).toBe(false);
	});

	test("has no app bar: it is the whole window", async () => {
		await openPage();

		expect(codeField()).not.toBeNull();
		expect(document.querySelector("header")).toBeNull();
		expect([...document.querySelectorAll("button")].map((button) => accessibleName(button))).not.toContain("Log out");
	});

	test("does not show the form while it is still finding out whether it is paired", async () => {
		const pending = deferred();
		screenReply = () => pending.promise;
		await openPage();

		expect(codeField()).toBeNull();

		pending.resolve(Promise.reject(httpError(401, NOT_PAIRED, SCREEN_URL)));
		await settle();
		expect(codeField()).not.toBeNull();
	});

	test("opens no socket and watches nothing while unpaired", async () => {
		await openPage();

		expect(codeField()).not.toBeNull();
		expect(fake.sockets.flatMap((socket) => watchesOn(socket))).toHaveLength(0);
	});
});

describe("pairing", () => {
	test.each([
		["with the dash, in lower case", "k7p4-qxm2"],
		["without the dash", "K7P4QXM2"],
		["with spaces around and between", " K7P4 QXM2 "],
	])("sends a code typed %s to POST /api/presenters as JSON", async (_how, typed) => {
		mockedAxios.post.mockResolvedValueOnce({ status: 204, data: "" });
		await openPage();

		await pairWith(typed);

		const posts = pairPosts();
		expect(posts).toHaveLength(1);
		const [, body, options] = posts[0];
		expect(pairPresenterRequestSchema.parse(body).code).toBe("K7P4QXM2");
		expect(options).toEqual(expect.objectContaining({ headers: expect.objectContaining({ "Content-Type": "application/json" }) }));
	});

	test("once paired, reads its screen and shows the projector, then watches it", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 204, data: "" });
		await openPage();
		const readsBefore = screenReads();

		screenReply = replyWith(presenterScreen());
		await pairWith("K7P4-QXM2");

		expect(screenReads()).toBeGreaterThan(readsBefore);
		expect(codeField()).toBeNull();
		expect(pageText()).toContain(PRESENTER_JOIN_CODE);
		expect(pageText()).toContain(`Join at ${window.location.host}/join`);

		const socket = lastSocket();
		socket.accept();
		await settle();
		expect(watchesOn(socket)).toHaveLength(1);
	});

	test("an empty code is refused at the field with the contract's sentence, and nothing is sent", async () => {
		await openPage();

		await pairWith("");

		expect(description(theField())).toContain(PRESENTER_CODE_REQUIRED);
		expect(pairPosts()).toHaveLength(0);
	});

	test.each([["too short", "K7P4"], ["too long", "K7P4-QXM2A"], ["with a letter the alphabet leaves out", "K7P4-QXMO"]])("a code %s is refused at the field, and nothing is sent", async (_what, typed) => {
		await openPage();

		await pairWith(typed);

		expect(description(theField())).toContain(PRESENTER_CODE_MALFORMED);
		expect(pairPosts()).toHaveLength(0);
	});

	test.each([
		["a wrong, used or expired code (400)", () => httpError(400, { error: INVALID_PRESENTER_CODE }, PAIR_URL), INVALID_PRESENTER_CODE],
		["too many attempts (429)", () => httpError(429, { error: TOO_MANY_PAIRINGS }, PAIR_URL), TOO_MANY_PAIRINGS],
		["no connection", () => networkError(PAIR_URL), "Cannot connect to server"],
	])("%s shows the API's sentence in an alert, keeps the code, and moves focus to the alert or the field", async (_what, failure, sentence) => {
		mockedAxios.post.mockRejectedValueOnce(failure());
		await openPage();

		await pairWith("K7P4-QXM2");

		expect(alertText()).toContain(sentence);
		expect(theField().value).toBe("K7P4-QXM2");
		const alert = [...document.querySelectorAll<HTMLElement>("[role=\"alert\"]")].find((element) => (element.textContent ?? "").includes(sentence));
		const focused = document.activeElement;
		const onAlert = alert !== undefined && focused !== null && alert.contains(focused);
		expect(onAlert || focused === theField(), "focus moves to the alert or back to the field").toBe(true);
		expect(fake.sockets.flatMap((socket) => watchesOn(socket))).toHaveLength(0);
	});

	test("a wrong code's sentence is the same one for every refusal, and trying again clears it once paired", async () => {
		mockedAxios.post.mockRejectedValueOnce(httpError(400, { error: INVALID_PRESENTER_CODE }, PAIR_URL));
		await openPage();
		await pairWith("ZZZZ-ZZZZ");
		expect(alertText()).toContain(INVALID_PRESENTER_CODE);

		mockedAxios.post.mockResolvedValueOnce({ status: 204, data: "" });
		screenReply = replyWith(presenterScreen());
		await pairWith("K7P4-QXM2");

		expect(codeField()).toBeNull();
		expect(alertText()).not.toContain(INVALID_PRESENTER_CODE);
		expect(pageText()).toContain(PRESENTER_JOIN_CODE);
	});

	test("pairs once when submitted again while the first request is on its way", async () => {
		const pending = deferred();
		mockedAxios.post.mockReturnValueOnce(pending.promise);
		await openPage();

		await pairWith("K7P4-QXM2");
		submitButton().click();
		await settle();
		expect(pairPosts()).toHaveLength(1);

		screenReply = replyWith(presenterScreen());
		pending.resolve({ status: 204, data: "" });
		await settle();
		expect(pairPosts()).toHaveLength(1);
		expect(pageText()).toContain(PRESENTER_JOIN_CODE);
	});
});

describe("the paired projector", () => {
	test("a projector already paired shows its screen on load, with no form, and watches over presenter:watch", async () => {
		screenReply = replyWith(presenterScreen());
		await openPage();

		expect(codeField()).toBeNull();
		expect(pageText()).toContain(PRESENTER_JOIN_CODE);

		const socket = lastSocket();
		socket.accept();
		await settle();
		const watches = watchesOn(socket);
		expect(watches).toHaveLength(1);
		expect(watches[0].args, "presenter:watch carries only its ack: the cookie names the session").toHaveLength(1);
	});

	test("takes the screen its watch acks with", async () => {
		screenReply = replyWith(presenterScreen());
		await openPage();

		await connectWith(questionScreen(2, stamp(1)));

		expect(pageText()).toContain("Question 1");
		expect(pageText()).toContain("What is 2 + 2?");
		expect(pageText()).toContain("2 answers");
	});

	test("answer counts pushed to the presenter room update the screen", async () => {
		screenReply = replyWith(questionScreen(0));
		await openPage();
		const socket = await connectWith(questionScreen(0));
		expect(pageText()).toContain("0 answers");

		socket.fire("session:responseCount", { sessionId: PRESENTER_SESSION_ID, questionId: q1.id, version: 1, responseCount: 1 });
		await settle();
		expect(pageText()).toContain("1 answer");
		expect(pageText()).not.toContain("0 answers");

		socket.fire("session:responseCount", { sessionId: PRESENTER_SESSION_ID, questionId: q1.id, version: 3, responseCount: 3 });
		socket.fire("session:responseCount", { sessionId: PRESENTER_SESSION_ID, questionId: q1.id, version: 2, responseCount: 2 });
		await settle();
		expect(pageText(), "an older count is dropped").toContain("3 answers");
	});

	test("a state for another question fetches the screen again and shows it", async () => {
		screenReply = replyWith(presenterScreen());
		await openPage();
		const socket = await connectWith(presenterScreen());
		const readsBefore = screenReads();

		screenReply = replyWith(questionScreen(0, stamp(1)));
		socket.fire("session:state", stateOf(questionScreen(0, stamp(1))));
		await settle();

		expect(screenReads()).toBeGreaterThan(readsBefore);
		expect(pageText()).toContain("Question 1");
		expect(pageText()).toContain("What is 2 + 2?");
	});

	test("a session that has ended says so", async () => {
		screenReply = replyWith(presenterScreen());
		await openPage();
		const socket = await connectWith(presenterScreen());

		socket.fire("session:state", stateOf(presenterScreen(), { status: "ended", updatedAt: stamp(2) }));
		await settle();

		expect(pageText()).toContain("This session has ended");
		expect(pageText()).not.toContain(`Join at ${window.location.host}/join`);
	});

	test("a projector paired with a session that has ended shows that on load", async () => {
		screenReply = replyWith(presenterScreen({ status: "ended", updatedAt: stamp(3) }));
		await openPage();

		expect(codeField()).toBeNull();
		expect(pageText()).toContain("This session has ended");
	});

	test("says it is reconnecting while the connection is down, and watches again once it is back", async () => {
		screenReply = replyWith(presenterScreen());
		await openPage();
		const socket = await connectWith(presenterScreen());
		expect(pageText()).not.toContain("Reconnecting");

		socket.drop();
		await settle();
		expect(pageText()).toContain("Reconnecting…");

		const latest = lastSocket();
		latest.accept();
		await settle();
		expect(watchesOn(latest).length, "a second watch once connected again").toBeGreaterThanOrEqual(latest === socket ? 2 : 1);
		await ackWatch(latest, { ok: true, screen: questionScreen(1, stamp(4)) });

		expect(pageText()).not.toContain("Reconnecting");
		expect(pageText()).toContain("Question 1");
	});

	test("stops watching when the page is left", async () => {
		screenReply = replyWith(presenterScreen());
		await openPage();
		const socket = await connectWith(presenterScreen());

		wrapper!.unmount();
		wrapper = undefined;

		expect(socket.disconnected).toBe(true);
	});
});

describe("a projector that is disconnected goes back to the form, saying so", () => {
	test("when the instructor disconnects it (presenter:disconnected)", async () => {
		screenReply = replyWith(questionScreen(2));
		await openPage();
		const socket = await connectWith(questionScreen(2));

		screenReply = notPaired;
		socket.fire("presenter:disconnected");
		await settle();

		expect(codeField()).not.toBeNull();
		expect(pageText()).toContain(DISCONNECTED);
		expect(pageText()).not.toContain("What is 2 + 2?");
		expect(pageText()).not.toContain(PRESENTER_JOIN_CODE);
		expect(socket.disconnected, "its socket is closed").toBe(true);
	});

	test("when its watch is refused as not paired", async () => {
		screenReply = replyWith(questionScreen(2));
		await openPage();
		const socket = lastSocket();
		socket.accept();
		await settle();

		screenReply = notPaired;
		await ackWatch(socket, { ok: false, error: PRESENTER_SOCKET_ERRORS.notPaired });

		expect(codeField()).not.toBeNull();
		expect(pageText()).toContain(DISCONNECTED);
		expect(pageText()).not.toContain("What is 2 + 2?");
		expect(socket.disconnected, "its socket is closed").toBe(true);
	});

	test("when reading its screen later answers 401", async () => {
		screenReply = replyWith(presenterScreen());
		await openPage();
		const socket = await connectWith(presenterScreen());

		screenReply = notPaired;
		socket.fire("session:state", stateOf(questionScreen(0, stamp(1))));
		await settle();

		expect(codeField()).not.toBeNull();
		expect(pageText()).toContain(DISCONNECTED);
		expect(pageText()).not.toContain(PRESENTER_JOIN_CODE);
		expect(socket.disconnected, "its socket is closed").toBe(true);
	});

	test("a projector that was never paired is not told it was disconnected", async () => {
		await openPage();

		expect(codeField()).not.toBeNull();
		expect(pageText()).not.toContain(DISCONNECTED);
	});

	test("pairing again from the form shows the projector and drops the sentence", async () => {
		screenReply = replyWith(presenterScreen());
		await openPage();
		const socket = await connectWith(presenterScreen());
		screenReply = notPaired;
		socket.fire("presenter:disconnected");
		await settle();
		expect(pageText()).toContain(DISCONNECTED);

		mockedAxios.post.mockResolvedValueOnce({ status: 204, data: "" });
		screenReply = replyWith(presenterScreen({ updatedAt: stamp(5) }));
		await pairWith("K7P4-QXM2");

		expect(codeField()).toBeNull();
		expect(pageText()).not.toContain(DISCONNECTED);
		expect(pageText()).toContain(PRESENTER_JOIN_CODE);
		const latest = lastSocket();
		const watchesBefore = latest === socket ? watchesOn(socket).length : 0;
		latest.accept();
		await settle();
		expect(watchesOn(latest).length, "it watches again, under the new pairing").toBeGreaterThan(watchesBefore);
	});
});
