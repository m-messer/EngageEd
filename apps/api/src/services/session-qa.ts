import type { Session, SessionQaSettings, SessionQaState } from "@engageed/shared";
import type { sessions } from "@engageed/db";
import type { ServerRegistry } from "../registry";

/** The Q&A columns of a session's row. */
export type SessionQaColumns = Pick<typeof sessions.$inferSelect, "qaEnabled" | "qaPerMinute">;

/**
 * The question on screen as Q&A sees it (F18): whether it is a Q&A slot, as
 * `isQaSlotType` decides from the type of the version its session pinned,
 * and its phase, null when nothing is on screen.
 */
export type QaScreen = { slot: boolean; phase: Session["questionPhase"] };

/** A session's Q&A settings as its instructor sees them (F18). */
export function toSessionQaSettings(row: SessionQaColumns): SessionQaSettings {
	return { enabled: row.qaEnabled, perMinute: row.qaPerMinute };
}

/**
 * Whether a question of `type` is a Q&A slot (F18): its plugin's shared part
 * sets `audienceQuestions`. A type no installed plugin provides is not, and
 * nor is nothing on screen (null). Core never names the type; it asks the
 * registry it is given, within the request or job that gave it.
 */
export function isQaSlotType(registry: ServerRegistry, type: string | null): boolean {
	if (type === null) {
		return false;
	}
	return registry.plugin(type)?.shared.audienceQuestions === true;
}

/**
 * Whether a student may ask (F18): while the session is live and either its
 * instructor has switched Q&A on, or a Q&A slot is on screen and open. This
 * is the one open rule; every producer of the Q&A state and the Q&A store ask
 * it. The status is the database's, which also has `draft`.
 */
export function isQaOpen(session: { status: string; qa: Pick<SessionQaSettings, "enabled"> }, screen: QaScreen): boolean {
	if (session.status !== "live") {
		return false;
	}
	return session.qa.enabled || (screen.slot && screen.phase === "open");
}

/**
 * Whether a question asked now belongs to the Q&A slot on screen (F18): while
 * the session is live and the slot is open, whether or not Q&A is also on.
 */
export function isSlotOpen(session: { status: string }, screen: QaScreen): boolean {
	return session.status === "live" && screen.slot && screen.phase === "open";
}

/**
 * The Q&A state everyone watching a session is told (F18): `open` as
 * `isQaOpen` says, and `slot` while a Q&A slot is on screen in a live
 * session, open or closed. Once the session has ended both are false.
 */
export function toSessionQaState(session: Pick<Session, "status" | "qa">, screen: QaScreen): SessionQaState {
	return {
		open: isQaOpen(session, screen),
		slot: session.status === "live" && screen.slot,
		perMinute: session.qa.perMinute,
	};
}
