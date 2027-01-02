import { describe, expect, it } from "vitest";
import { createServerRegistry } from "@engageed/plugin-sdk/server";
import { shortManifest, shortPlugin } from "@engageed/plugin-sdk/testing";
import { isQaOpen, isQaSlotType, isSlotOpen, type QaScreen, toSessionQaSettings, toSessionQaState } from "../../../src/services/session-qa";

/** Nothing on screen. */
const EMPTY: QaScreen = { slot: false, phase: null };
const OPEN_SLOT: QaScreen = { slot: true, phase: "open" };
const CLOSED_SLOT: QaScreen = { slot: true, phase: "closed" };
const OPEN_QUESTION: QaScreen = { slot: false, phase: "open" };

describe("toSessionQaSettings", () => {
	it("gives the instructor the stored switch and limit", () => {
		expect(toSessionQaSettings({ qaEnabled: true, qaPerMinute: 12 })).toEqual({ enabled: true, perMinute: 12 });
		expect(toSessionQaSettings({ qaEnabled: false, qaPerMinute: 5 })).toEqual({ enabled: false, perMinute: 5 });
	});
});

describe("toSessionQaState", () => {
	it("is open while Q&A is switched on and the session is live", () => {
		expect(toSessionQaState({ status: "live", qa: { enabled: true, perMinute: 7 } }, EMPTY)).toEqual({ open: true, slot: false, perMinute: 7 });
	});

	it("is closed while Q&A is switched off", () => {
		expect(toSessionQaState({ status: "live", qa: { enabled: false, perMinute: 7 } }, OPEN_QUESTION)).toEqual({ open: false, slot: false, perMinute: 7 });
	});

	it("is closed once the session has ended, keeping the limit", () => {
		expect(toSessionQaState({ status: "ended", qa: { enabled: true, perMinute: 30 } }, EMPTY)).toEqual({ open: false, slot: false, perMinute: 30 });
	});

	it("is open and a slot while a slot is on screen and open, with Q&A off (F18)", () => {
		expect(toSessionQaState({ status: "live", qa: { enabled: false, perMinute: 5 } }, OPEN_SLOT)).toEqual({ open: true, slot: true, perMinute: 5 });
	});

	it("is a slot but closed while a closed slot is on screen with Q&A off, and open with it on", () => {
		expect(toSessionQaState({ status: "live", qa: { enabled: false, perMinute: 5 } }, CLOSED_SLOT)).toEqual({ open: false, slot: true, perMinute: 5 });
		expect(toSessionQaState({ status: "live", qa: { enabled: true, perMinute: 5 } }, CLOSED_SLOT)).toEqual({ open: true, slot: true, perMinute: 5 });
	});

	it("is all false beside the limit once the session has ended, even with a slot named", () => {
		expect(toSessionQaState({ status: "ended", qa: { enabled: true, perMinute: 9 } }, OPEN_SLOT)).toEqual({ open: false, slot: false, perMinute: 9 });
	});
});

describe("isQaOpen", () => {
	it("is open while the session is live and Q&A is on, or a slot is open", () => {
		expect(isQaOpen({ status: "live", qa: { enabled: true } }, EMPTY)).toBe(true);
		expect(isQaOpen({ status: "live", qa: { enabled: false } }, OPEN_SLOT)).toBe(true);
		expect(isQaOpen({ status: "live", qa: { enabled: false } }, CLOSED_SLOT)).toBe(false);
		expect(isQaOpen({ status: "live", qa: { enabled: false } }, OPEN_QUESTION)).toBe(false);
	});

	it("is closed in a session that is not live, whatever is on screen", () => {
		expect(isQaOpen({ status: "ended", qa: { enabled: true } }, OPEN_SLOT)).toBe(false);
		expect(isQaOpen({ status: "draft", qa: { enabled: true } }, OPEN_SLOT)).toBe(false);
	});
});

describe("isSlotOpen", () => {
	it("is true only while a slot is on screen and open in a live session, whatever the switch", () => {
		expect(isSlotOpen({ status: "live" }, OPEN_SLOT)).toBe(true);
		expect(isSlotOpen({ status: "live" }, CLOSED_SLOT)).toBe(false);
		expect(isSlotOpen({ status: "live" }, OPEN_QUESTION)).toBe(false);
		expect(isSlotOpen({ status: "live" }, EMPTY)).toBe(false);
		expect(isSlotOpen({ status: "ended" }, OPEN_SLOT)).toBe(false);
	});
});

describe("isQaSlotType", () => {
	const flagged = { ...shortPlugin, shared: { ...shortPlugin.shared, audienceQuestions: true as const } };
	const other = { ...shortPlugin, manifest: { ...shortManifest, id: "org.example.other" }, type: "org.example.other" };
	const registry = createServerRegistry([flagged, other]);

	it("is true for a type whose plugin collects audience questions", () => {
		expect(isQaSlotType(registry, flagged.type)).toBe(true);
	});

	it("is false for a type whose plugin does not, for a type no plugin provides, and for nothing on screen", () => {
		expect(isQaSlotType(registry, other.type)).toBe(false);
		expect(isQaSlotType(registry, "org.example.missing")).toBe(false);
		expect(isQaSlotType(registry, null)).toBe(false);
	});
});
