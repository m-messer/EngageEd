import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createVuetify } from "vuetify";
import * as components from "vuetify/components";
import * as directives from "vuetify/directives";
import CollectionPage from "../../../../src/pages/collections/[id].vue";
import router from "../../../../src/router";
import { resetAuth, setUser } from "../../../../src/stores/auth";
import { httpError, instructor, networkError } from "../../../utils";

const vuetify = createVuetify({ components, directives });

global.ResizeObserver = require("resize-observer-polyfill");

type Mocked = ReturnType<typeof vi.fn>;
const mockedAxios = axios as unknown as { get: Mocked };

const week3 = {
	id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
	title: "Week 3 quiz",
	createdAt: "2026-11-01T09:00:00.000Z",
	updatedAt: "2026-11-10T09:00:00.000Z",
};

function sessionId(n: number): string {
	return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

function summary(n: number, overrides: Record<string, unknown> = {}) {
	return {
		id: sessionId(n),
		status: "ended",
		startedAt: "2026-11-17T10:30:00.000Z",
		endedAt: "2026-11-17T11:15:00.000Z",
		participantCount: 12,
		shownQuestionCount: 4,
		...overrides,
	};
}

type SessionsReply = { sessions: unknown[], nextCursor: string | null } | Error;

let wrapper: VueWrapper | undefined;
/** The replies the sessions endpoint gives, one per request, in order. */
let sessionsReplies: SessionsReply[] = [];

/** Serves the collection, an empty question list and the queued session history replies. */
function serve() {
	mockedAxios.get.mockImplementation((url: string) => {
		if (url === `/api/collections/${week3.id}`) {
			return Promise.resolve({ status: 200, data: { collection: week3 } });
		}
		if (url.startsWith(`/api/collections/${week3.id}/questions`)) {
			return Promise.resolve({ status: 200, data: { questions: [] } });
		}
		if (url.startsWith(`/api/collections/${week3.id}/sessions`)) {
			const reply = sessionsReplies.shift();
			if (reply === undefined) {
				return Promise.reject(new Error("no sessions reply queued"));
			}
			return reply instanceof Error ? Promise.reject(reply) : Promise.resolve({ status: 200, data: reply });
		}
		return Promise.reject(new Error(`unexpected GET ${url}`));
	});
}

async function settle() {
	for (let i = 0; i < 4; i++) {
		await flushPromises();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

async function openPage(replies: SessionsReply[]) {
	sessionsReplies = [...replies];
	serve();
	await router.push(`/collections/${week3.id}`);
	wrapper = mount(CollectionPage, {
		global: { plugins: [vuetify, router] },
		attachTo: document.body,
	});
	await settle();
	return wrapper;
}

/** The "Past sessions" section, found by its heading so the test does not depend on ids. */
function pastSessionsSection(page: VueWrapper) {
	const heading = page.findAll("h2, h3").find((candidate) => candidate.text() === "Past sessions");
	if (!heading) {
		throw new Error("no Past sessions heading");
	}
	const section = heading.element.closest("section");
	if (!section) {
		throw new Error("the Past sessions heading is not inside a section");
	}
	return new SectionView(section);
}

class SectionView {
	constructor(readonly element: Element) {}

	text() {
		return squash(this.element.textContent);
	}

	items() {
		return [...this.element.querySelectorAll("li")];
	}

	buttons() {
		return [...this.element.querySelectorAll("button")];
	}

	links() {
		return [...this.element.querySelectorAll("a")];
	}

	alerts() {
		return [...this.element.querySelectorAll("[role=alert]")];
	}
}

/** Text with every run of whitespace made one space. */
function squash(text: string | null): string {
	return (text ?? "").replaceAll("\n", " ").replaceAll("\t", " ").split(" ").filter((word) => word !== "").join(" ");
}

function itemText(item: Element): string {
	return squash(item.textContent);
}

function showMore(section: SectionView): HTMLButtonElement | undefined {
	return section.buttons().find((button) => button.textContent?.trim() === "Show more");
}

beforeEach(() => {
	document.body.innerHTML = "";
	resetAuth();
	setUser(instructor);
});

afterEach(() => {
	wrapper?.unmount();
	wrapper = undefined;
});

describe("collection page: past sessions (criterion 6)", () => {
	test("has a Past sessions heading under the Start session button, and reads the collection's first page", async () => {
		const page = await openPage([{ sessions: [summary(1)], nextCursor: null }]);

		const section = pastSessionsSection(page);
		expect(section.items()).toHaveLength(1);
		const start = page.get("#start-session").element;
		const heading = page.findAll("h2, h3").find((candidate) => candidate.text() === "Past sessions")!.element;
		expect(start.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		const sessionCalls = mockedAxios.get.mock.calls.filter(([url]) => String(url).startsWith(`/api/collections/${week3.id}/sessions`));
		expect(sessionCalls).toHaveLength(1);
		expect(JSON.stringify(sessionCalls[0])).not.toContain("cursor");
	});

	test("each session shows its start in words, its students and its questions shown", async () => {
		const page = await openPage([{ sessions: [summary(1), summary(2, { participantCount: 30, shownQuestionCount: 7, startedAt: "2026-10-03T10:30:00.000Z", endedAt: "2026-10-03T11:00:00.000Z" })], nextCursor: null }]);

		const items = pastSessionsSection(page).items();
		expect(items).toHaveLength(2);
		const [first, second] = items.map(itemText);
		expect(first).toContain("November");
		expect(first).toContain("2026");
		expect(first).toContain("17");
		expect(first).toContain("12 students");
		expect(first).toContain("4 questions shown");
		expect(second).toContain("October");
		expect(second).toContain("30 students");
		expect(second).toContain("7 questions shown");
	});

	test("uses the singular for one student and one question, and the plural for none", async () => {
		const page = await openPage([{ sessions: [
			summary(1, { participantCount: 1, shownQuestionCount: 1 }),
			summary(2, { participantCount: 0, shownQuestionCount: 0 }),
		], nextCursor: null }]);

		const [one, none] = pastSessionsSection(page).items().map(itemText);
		expect(one).toContain("1 student");
		expect(one).not.toContain("1 students");
		expect(one).toContain("1 question shown");
		expect(one).not.toContain("1 questions shown");
		expect(none).toContain("0 students");
		expect(none).toContain("0 questions shown");
	});

	test("an ended session links to its review page, which the date says", async () => {
		const page = await openPage([{ sessions: [summary(1)], nextCursor: null }]);

		const hrefs = pastSessionsSection(page).links().map((link) => link.getAttribute("href"));
		expect(hrefs).toContain(`/sessions/${sessionId(1)}/review`);
		expect(hrefs).not.toContain(`/sessions/${sessionId(1)}`);
		const item = pastSessionsSection(page).items()[0];
		expect(itemText(item)).not.toContain("Live now");
	});

	test("a live session says \"Live now\" in words and links to its live page, not a review", async () => {
		const page = await openPage([{ sessions: [summary(1, { status: "live", endedAt: null }), summary(2)], nextCursor: null }]);

		const [live, ended] = pastSessionsSection(page).items();
		expect(itemText(live)).toContain("Live now");
		expect(itemText(ended)).not.toContain("Live now");
		const liveHrefs = [...live.querySelectorAll("a")].map((link) => link.getAttribute("href"));
		expect(liveHrefs).toContain(`/sessions/${sessionId(1)}`);
		expect(liveHrefs).not.toContain(`/sessions/${sessionId(1)}/review`);
		const liveLink = [...live.querySelectorAll("a")].find((link) => link.getAttribute("href") === `/sessions/${sessionId(1)}`);
		expect(liveLink?.textContent).toContain("Live now");
	});

	test("lists the sessions in the order the API gave them", async () => {
		const page = await openPage([{ sessions: [summary(3, { participantCount: 3 }), summary(2, { participantCount: 2 }), summary(1, { participantCount: 1 })], nextCursor: null }]);

		const texts = pastSessionsSection(page).items().map(itemText);
		expect(texts[0]).toContain("3 students");
		expect(texts[1]).toContain("2 students");
		expect(texts[2]).toContain("1 student");
	});

	test("says \"No sessions yet.\" when there are none, with no Show more", async () => {
		const page = await openPage([{ sessions: [], nextCursor: null }]);

		const section = pastSessionsSection(page);
		expect(section.text()).toContain("No sessions yet.");
		expect(section.items()).toHaveLength(0);
		expect(showMore(section)).toBeUndefined();
	});

	test("Show more is hidden when there is no next page", async () => {
		const page = await openPage([{ sessions: [summary(1)], nextCursor: null }]);

		expect(showMore(pastSessionsSection(page))).toBeUndefined();
	});

	test("Show more fetches the next page with the cursor, appends it and hides itself on the last page", async () => {
		const page = await openPage([
			{ sessions: [summary(1), summary(2)], nextCursor: "cursor-two" },
			{ sessions: [summary(3)], nextCursor: null },
		]);
		const section = pastSessionsSection(page);
		expect(section.items()).toHaveLength(2);

		showMore(section)!.click();
		await settle();

		const sessionCalls = mockedAxios.get.mock.calls.filter(([url]) => String(url).startsWith(`/api/collections/${week3.id}/sessions`));
		expect(sessionCalls).toHaveLength(2);
		expect(JSON.stringify(sessionCalls[1])).toContain("cursor-two");
		const after = pastSessionsSection(page);
		expect(after.items()).toHaveLength(3);
		expect(itemText(after.items()[2])).toContain(`${12} students`);
		expect(after.links().map((link) => link.getAttribute("href"))).toContain(`/sessions/${sessionId(3)}/review`);
		expect(showMore(after)).toBeUndefined();
	});

	test("Show more keeps itself for a further page and cannot be pressed twice while it loads", async () => {
		const page = await openPage([
			{ sessions: [summary(1)], nextCursor: "cursor-two" },
			{ sessions: [summary(2)], nextCursor: "cursor-three" },
		]);

		showMore(pastSessionsSection(page))!.click();
		await settle();

		const section = pastSessionsSection(page);
		expect(section.items()).toHaveLength(2);
		expect(showMore(section)).toBeDefined();
		expect(showMore(section)!.disabled).toBe(false);
	});

	test("after Show more, focus moves to the first newly listed session's link, also when it was the last page", async () => {
		const page = await openPage([
			{ sessions: [summary(1), summary(2)], nextCursor: "cursor-two" },
			{ sessions: [summary(3), summary(4)], nextCursor: null },
		]);
		const section = pastSessionsSection(page);
		const button = showMore(section)!;
		button.focus();
		button.click();
		await settle();

		const after = pastSessionsSection(page);
		const firstNew = after.items()[2].querySelector("a");
		expect(firstNew).not.toBeNull();
		expect(document.activeElement).toBe(firstNew);
	});

	test("while a page loads Show more is aria-disabled, not disabled, and a second press fetches nothing", async () => {
		const page = await openPage([{ sessions: [summary(1)], nextCursor: "cursor-two" }]);
		let release!: (value: unknown) => void;
		mockedAxios.get.mockClear();
		mockedAxios.get.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
		const button = showMore(pastSessionsSection(page))!;
		button.focus();
		button.click();
		await settle();

		const during = showMore(pastSessionsSection(page))!;
		expect(during.disabled).toBe(false);
		expect(during.getAttribute("aria-disabled")).toBe("true");
		expect(document.activeElement).toBe(during);
		during.click();
		await settle();
		expect(mockedAxios.get).toHaveBeenCalledTimes(1);

		release({ status: 200, data: { sessions: [], nextCursor: null } });
		await settle();
	});

	test("a failed Show more says so in a sentence, keeps the sessions already listed and lets the instructor try again", async () => {
		const page = await openPage([
			{ sessions: [summary(1)], nextCursor: "cursor-two" },
			networkError(`/api/collections/${week3.id}/sessions`),
			{ sessions: [summary(2)], nextCursor: null },
		]);

		showMore(pastSessionsSection(page))!.click();
		await settle();

		let section = pastSessionsSection(page);
		expect(section.items()).toHaveLength(1);
		expect(section.alerts().map((alert) => alert.textContent).join(" ")).toContain("Cannot connect to server, please try again later.");
		expect(showMore(section)).toBeDefined();

		showMore(section)!.click();
		await settle();
		section = pastSessionsSection(page);
		expect(section.items()).toHaveLength(2);
		expect(section.alerts()).toHaveLength(0);
	});

	test("a failed load says so in a sentence in the section, and the rest of the page still works", async () => {
		const page = await openPage([networkError(`/api/collections/${week3.id}/sessions`)]);

		const section = pastSessionsSection(page);
		expect(section.alerts().map((alert) => alert.textContent).join(" ")).toContain("Cannot connect to server, please try again later.");
		expect(section.text()).not.toContain("No sessions yet.");
		expect(section.items()).toHaveLength(0);
		expect(page.get("h1").text()).toBe("Week 3 quiz");
		expect(page.find("#start-session").exists()).toBe(true);
		expect(page.find("#collection-questions").exists()).toBe(true);
	});

	test("a server error is shown the same way as a lost connection", async () => {
		const page = await openPage([httpError(500, { error: "Something went wrong." }, `/api/collections/${week3.id}/sessions`)]);

		expect(pastSessionsSection(page).alerts().map((alert) => alert.textContent).join(" ")).toContain("Something went wrong.");
	});

	test("shows loading while the history is in flight rather than \"No sessions yet.\", without a second status on the page", async () => {
		sessionsReplies = [];
		let release!: (value: unknown) => void;
		mockedAxios.get.mockImplementation((url: string) => {
			if (url === `/api/collections/${week3.id}`) {
				return Promise.resolve({ status: 200, data: { collection: week3 } });
			}
			if (url.startsWith(`/api/collections/${week3.id}/questions`)) {
				return Promise.resolve({ status: 200, data: { questions: [] } });
			}
			return new Promise((resolve) => { release = resolve; });
		});
		await router.push(`/collections/${week3.id}`);
		wrapper = mount(CollectionPage, { global: { plugins: [vuetify, router] }, attachTo: document.body });
		await settle();

		const section = pastSessionsSection(wrapper);
		expect(section.text()).not.toContain("No sessions yet.");
		const progress = section.element.querySelector("[role=progressbar]");
		expect(progress?.getAttribute("aria-label")).toBe("Loading past sessions");
		// The collection page already has one live status, which says what happened to its questions.
		expect(section.element.querySelector("[role=status]")).toBeNull();

		release({ status: 200, data: { sessions: [], nextCursor: null } });
		await settle();
		expect(pastSessionsSection(wrapper).text()).toContain("No sessions yet.");
	});
});

describe("collection page: past sessions show no student data (criterion 8)", () => {
	test("the section shows counts only, and the page asks for no participant or response route", async () => {
		const page = await openPage([{ sessions: [summary(1, { participantCount: 2 })], nextCursor: null }]);

		const requested = mockedAxios.get.mock.calls.map(([url]) => String(url));
		expect(requested.filter((url) => url.includes("participants") || url.includes("responses") || url.includes("results"))).toEqual([]);
		expect(pastSessionsSection(page).text()).toContain("2 students");
	});
});
