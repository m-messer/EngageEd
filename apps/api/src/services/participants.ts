import { and, eq, inArray } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { type ParticipantSessionResponse, sessionStatusSchema } from "@engageed/shared";
import { collections, participants, schema, sessions } from "@engageed/db";
import { installedRegistry, type ServerRegistry } from "../registry";
import { onScreenType, pinnedType, toQuestionPhase } from "./live-sessions";
import { isQaSlotType, toSessionQaSettings, toSessionQaState } from "./session-qa";
import type { ParticipantClaims } from "./participant-tokens";
import { queryFailure } from "./pg-errors";

/**
 * Students who joined a session (ADR-008). The store trusts the claims it is
 * given: the route verifies the participant token before calling it.
 */
export type ParticipantStore = {
	/**
	 * Joins the live session with `joinCode` (already upper case) as
	 * `displayName`. When `rejoin` names a participant of that same session,
	 * renames them (`created: false`); otherwise adds a participant. Undefined
	 * when no live session has the code. Each is one transaction that locks
	 * the session row first, so a join racing the session's end never lands
	 * in it.
	 */
	join(
		joinCode: string,
		displayName: string,
		rejoin?: ParticipantClaims,
	): Promise<{ body: ParticipantSessionResponse; created: boolean } | undefined>;
	/** The participant and their session, live or ended; undefined if either is gone. */
	current(claims: ParticipantClaims): Promise<ParticipantSessionResponse | undefined>;
};

export type ParticipantStoreOptions = {
	/** The installed plugins, asked whether the question on screen is a Q&A slot (F18); the registry of the bundled `PLUGINS` when left out. */
	registry?: ServerRegistry;
};

const STORE = "participants";

type Db = NodePgDatabase<typeof schema>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** The session as a participant sees it, with its collection's title. */
const sessionColumns = {
	sessionId: sessions.id,
	joinCode: sessions.joinCode,
	status: sessions.status,
	currentQuestionId: sessions.currentQuestionId,
	questionClosed: sessions.questionClosed,
	answerRevealed: sessions.answerRevealed,
	resultsShown: sessions.resultsShown,
	updatedAt: sessions.updatedAt,
	qaEnabled: sessions.qaEnabled,
	qaPerMinute: sessions.qaPerMinute,
	collectionTitle: collections.title,
};

type SessionRow = Pick<
	typeof sessions.$inferSelect,
	"joinCode" | "status" | "currentQuestionId" | "questionClosed" | "answerRevealed" | "resultsShown" | "updatedAt" | "qaEnabled" | "qaPerMinute"
> & {
	sessionId: string;
	collectionTitle: string;
};
type ParticipantRow = { id: string; displayName: string };

/**
 * The participant and their session as they are told it. `onScreenSlot` is
 * whether the question on screen is a Q&A slot (F18), decided from the type
 * of the version the session pinned for it.
 */
function toResponse(participant: ParticipantRow, session: SessionRow, onScreenSlot: boolean): ParticipantSessionResponse {
	// The database's enum also has `draft`, which students never see.
	const status = sessionStatusSchema.safeParse(session.status);
	if (!status.success) {
		throw new Error(`${STORE}: session has status ${session.status}`);
	}
	const { questionClosed, qaEnabled, qaPerMinute, ...shown } = session;
	const questionPhase = toQuestionPhase({ currentQuestionId: session.currentQuestionId, questionClosed });
	return {
		participant: { id: participant.id, displayName: participant.displayName },
		session: {
			...shown,
			status: status.data,
			questionPhase,
			updatedAt: session.updatedAt.toISOString(),
			// Only the state everyone watching is told, never the instructor's settings.
			qa: toSessionQaState(
				{ status: status.data, qa: toSessionQaSettings({ qaEnabled, qaPerMinute }) },
				{ slot: onScreenSlot, phase: questionPhase },
			),
		},
	};
}

/**
 * The live session with `joinCode` (and `sessionId`, when given) and its
 * collection's title, its row locked FOR SHARE until the transaction commits:
 * a concurrent end waits for that, and if it committed first, Postgres
 * re-checks `status = 'live'` against the ended row and this finds nothing.
 */
async function liveSession(tx: Tx, joinCode: string, sessionId?: string): Promise<SessionRow | undefined> {
	const [session] = await tx
		.select(sessionColumns)
		.from(sessions)
		.innerJoin(collections, eq(collections.id, sessions.collectionId))
		.where(
			and(
				eq(sessions.joinCode, joinCode),
				eq(sessions.status, "live"),
				sessionId === undefined ? undefined : eq(sessions.id, sessionId),
			),
		)
		.for("share", { of: sessions });
	return session;
}

export function createParticipantStore(db: Db, { registry = installedRegistry() }: ParticipantStoreOptions = {}): ParticipantStore {
	/**
	 * Whether the locked session's question on screen is a Q&A slot (F18),
	 * read after the lock in its transaction, so a pin committed while the
	 * lock waited is seen.
	 */
	async function lockedSlot(tx: Tx, session: SessionRow): Promise<boolean> {
		return isQaSlotType(registry, await pinnedType(tx, session.sessionId, session.currentQuestionId));
	}

	async function attempt<T>(operation: string, run: () => Promise<T>): Promise<T> {
		try {
			return await run();
		} catch (error) {
			throw queryFailure(STORE, operation, error);
		}
	}

	function rename(joinCode: string, displayName: string, { participantId, sessionId }: ParticipantClaims) {
		return attempt("rename", () =>
			db.transaction(async (tx) => {
				const session = await liveSession(tx, joinCode, sessionId);
				if (!session) {
					return undefined;
				}
				const [renamed] = await tx
					.update(participants)
					.set({ displayName })
					.where(and(eq(participants.id, participantId), eq(participants.sessionId, session.sessionId)))
					.returning({ id: participants.id, displayName: participants.displayName });
				return renamed && toResponse(renamed, session, await lockedSlot(tx, session));
			}),
		);
	}

	function add(joinCode: string, displayName: string) {
		return attempt("join", () =>
			db.transaction(async (tx) => {
				const session = await liveSession(tx, joinCode);
				if (!session) {
					return undefined;
				}
				const [added] = await tx
					.insert(participants)
					.values({ sessionId: session.sessionId, displayName })
					.returning({ id: participants.id, displayName: participants.displayName });
				return toResponse(added, session, await lockedSlot(tx, session));
			}),
		);
	}

	return {
		async join(joinCode, displayName, rejoin) {
			if (rejoin) {
				const renamed = await rename(joinCode, displayName, rejoin);
				if (renamed) {
					return { body: renamed, created: false };
				}
			}
			const added = await add(joinCode, displayName);
			return added && { body: added, created: true };
		},

		current({ participantId, sessionId }) {
			return attempt("lookup", async () => {
				const [row] = await db
					// The pin's type in the same statement, from the same snapshot as the session.
					.select({ participant: { id: participants.id, displayName: participants.displayName }, session: sessionColumns, onScreenType })
					.from(participants)
					.innerJoin(sessions, eq(sessions.id, participants.sessionId))
					.innerJoin(collections, eq(collections.id, sessions.collectionId))
					.where(
						and(
							eq(participants.id, participantId),
							eq(participants.sessionId, sessionId),
							inArray(sessions.status, ["live", "ended"]),
						),
					);
				return row && toResponse(row.participant, row.session, isQaSlotType(registry, row.onScreenType));
			});
		},
	};
}
