import { z } from "zod";

/** Where a page of a collection's session history ended: the session it ended on. */
export type SessionHistoryPosition = { startedAt: Date; id: string };

const cursorBodySchema = z.strictObject({ startedAt: z.iso.datetime(), id: z.uuid() });

/** The opaque cursor for the page after `position`: its two fields as JSON, in base64url. */
export function encodeSessionHistoryCursor({ startedAt, id }: SessionHistoryPosition): string {
	return Buffer.from(JSON.stringify({ startedAt: startedAt.toISOString(), id })).toString("base64url");
}

/**
 * The position a cursor stands for, or undefined unless the API wrote it
 * exactly: one spelling of the base64url text, an object of just the two
 * fields, a start in the form `toISOString` writes and a UUID.
 */
export function decodeSessionHistoryCursor(cursor: string): SessionHistoryPosition | undefined {
	const bytes = Buffer.from(cursor, "base64url");
	if (bytes.toString("base64url") !== cursor) {
		return undefined;
	}
	let value: unknown;
	try {
		value = JSON.parse(bytes.toString("utf8"));
	} catch {
		return undefined;
	}
	const parsed = cursorBodySchema.safeParse(value);
	if (!parsed.success) {
		return undefined;
	}
	const startedAt = new Date(parsed.data.startedAt);
	if (startedAt.toISOString() !== parsed.data.startedAt) {
		return undefined;
	}
	return { startedAt, id: parsed.data.id };
}
