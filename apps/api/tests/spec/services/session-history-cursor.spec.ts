import { randomUUID } from "node:crypto";
import { SESSION_HISTORY_CURSOR_MAX_LENGTH } from "@engageed/shared";
import { describe, expect, it } from "vitest";
import { decodeSessionHistoryCursor, encodeSessionHistoryCursor } from "../../../src/services/session-history-cursor";

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

describe("session history cursor", () => {
	const position = { startedAt: new Date(Date.UTC(2026, 8, 1, 12, 30, 15, 123)), id: randomUUID() };

	it("reads back the position it was made from", () => {
		expect(decodeSessionHistoryCursor(encodeSessionHistoryCursor(position))).toEqual(position);
	});

	it("is short enough for the contract and safe in a URL", () => {
		const cursor = encodeSessionHistoryCursor(position);

		expect(cursor.length).toBeLessThanOrEqual(SESSION_HISTORY_CURSOR_MAX_LENGTH);
		expect(encodeURIComponent(cursor)).toBe(cursor);
	});

	it.each([
		["text that is not a cursor", "not-a-cursor"],
		["control characters", "\u0000\u0000"],
		["a cursor cut short", encodeSessionHistoryCursor(position).slice(0, 20)],
		["base64 with a padding character", `${encodeSessionHistoryCursor(position)}=`],
		["JSON that is not an object", encode([position.id])],
		["a missing id", encode({ startedAt: position.startedAt.toISOString() })],
		["an extra field", encode({ startedAt: position.startedAt.toISOString(), id: position.id, more: 1 })],
		["a start that is not a date", encode({ startedAt: "yesterday", id: position.id })],
		["a start that is not in the form the API writes", encode({ startedAt: "2026-09-01", id: position.id })],
		["a start that is not a string", encode({ startedAt: 5, id: position.id })],
		["an id that is not a UUID", encode({ startedAt: position.startedAt.toISOString(), id: "7" })],
	])("refuses %s", (_name, cursor) => {
		expect(decodeSessionHistoryCursor(cursor)).toBeUndefined();
	});
});
