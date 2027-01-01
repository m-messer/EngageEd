import type { Session, SessionQaSettings, SessionQaState } from "@engageed/shared";
import type { sessions } from "@engageed/db";

/** The Q&A columns of a session's row. */
export type SessionQaColumns = Pick<typeof sessions.$inferSelect, "qaEnabled" | "qaPerMinute">;

/** A session's Q&A settings as its instructor sees them (F18). */
export function toSessionQaSettings(row: SessionQaColumns): SessionQaSettings {
	return { enabled: row.qaEnabled, perMinute: row.qaPerMinute };
}

/**
 * The Q&A state everyone watching a session is told (F18): open while the
 * session is live and its instructor has switched Q&A on. Q&A slots arrive in
 * a later slice, which also opens Q&A while a slot is on screen and open and
 * sets `slot` while one is on screen; until then no question is a slot.
 */
export function toSessionQaState(session: Pick<Session, "status" | "qa">): SessionQaState {
	return {
		open: session.qa.enabled && session.status === "live",
		slot: false,
		perMinute: session.qa.perMinute,
	};
}
