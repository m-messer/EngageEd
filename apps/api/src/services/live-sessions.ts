import { randomInt } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { JOIN_CODE_ALPHABET, JOIN_CODE_LENGTH, type Session, type SessionState } from "@engageed/shared";
import * as schema from "../db/schema";
import { collections, questions, SESSIONS_COLLECTION_FK, SESSIONS_CURRENT_QUESTION_FK, sessions } from "../db/schema";
import { touchUpdatedAt } from "../db/timestamps";
import { CollectionNotFoundError, ownedCollection } from "./collections";
import { driverError, FOREIGN_KEY_VIOLATION, INVALID_TEXT_REPRESENTATION, queryFailure, UNIQUE_VIOLATION } from "./pg-errors";

/** The unique index that keeps join codes apart among sessions that have not ended. */
export const SESSIONS_JOIN_CODE_INDEX = "sessions_join_code_not_ended_unique";

/** How many join codes a start draws before it gives up (a 500): each collision is about 1 in 10^8 per live session. */
export const JOIN_CODE_ATTEMPTS = 5;

/** How many times a start goes round when the live session it collided with ended before it could be read. */
const START_ATTEMPTS = 5;

/** The session does not exist or is another instructor's; the route answers 404 either way. */
export class SessionNotFoundError extends Error {
	constructor() {
		super("session not found");
		this.name = "SessionNotFoundError";
	}
}

/** The session has ended, so its questions can no longer be opened or closed. */
export class SessionEndedError extends Error {
	constructor() {
		super("session has ended");
		this.name = "SessionEndedError";
	}
}

/** The question is not one of the session's collection (or does not exist). */
export class QuestionNotFoundError extends Error {
	constructor() {
		super("question not found");
		this.name = "QuestionNotFoundError";
	}
}

/** A collection without questions cannot be started. */
export class CollectionHasNoQuestionsError extends Error {
	constructor() {
		super("collection has no questions");
		this.name = "CollectionHasNoQuestionsError";
	}
}

/**
 * Live sessions of one instructor's collections. Like the collection store,
 * every method takes the owner's id first and treats another owner's session
 * exactly as one that does not exist. Every write is one statement that
 * authorises itself (the owner and, for a question, its collection are in
 * its WHERE), so nothing can change between a check and the write.
 */
export type LiveSessionStore = {
	/**
	 * Starts a live session of the collection, or returns the one that is
	 * already live (`created: false`). Throws `CollectionNotFoundError` or
	 * `CollectionHasNoQuestionsError`.
	 */
	start(ownerId: string, collectionId: string): Promise<{ session: Session; created: boolean }>;
	/** Undefined if there is no such session of this owner (or `sessionId` is not a UUID). */
	get(ownerId: string, sessionId: string): Promise<Session | undefined>;
	/**
	 * Opens `questionId` (closing whichever was open), or closes the open
	 * question with null. Throws `SessionNotFoundError`, `SessionEndedError`
	 * or `QuestionNotFoundError`, changing nothing.
	 */
	setCurrentQuestion(ownerId: string, sessionId: string, questionId: string | null): Promise<Session>;
	/** Ends the session and closes its question; an ended session comes back unchanged. Throws `SessionNotFoundError`. */
	end(ownerId: string, sessionId: string): Promise<Session>;
	/** What watchers are told: undefined if there is no such session of this owner. */
	state(ownerId: string, sessionId: string): Promise<SessionState | undefined>;
};

export type LiveSessionStoreOptions = {
	/** Draws a join code; defaults to `newJoinCode`. */
	newJoinCode?: () => string;
};

/** JOIN_CODE_LENGTH characters of JOIN_CODE_ALPHABET, from the crypto random source. */
export function newJoinCode(): string {
	let code = "";
	for (let i = 0; i < JOIN_CODE_LENGTH; i++) {
		code += JOIN_CODE_ALPHABET[randomInt(JOIN_CODE_ALPHABET.length)];
	}
	return code;
}

const STORE = "live-sessions";

type Db = NodePgDatabase<typeof schema>;

/** A sessions row joined to its collection's title, as the statements below return it. */
type Row = {
	id: string;
	collection_id: string;
	collection_title: string;
	join_code: string;
	status: string;
	current_question_id: string | null;
	started_at: Date | string;
	ended_at: Date | string | null;
	updated_at: Date | string;
};

const iso = (value: Date | string) => new Date(value).toISOString();

function toSession(row: Row): Session {
	if (row.status !== "live" && row.status !== "ended") {
		// Only a row written outside this store can be a draft.
		throw new Error(`${STORE}: session has status ${row.status}`);
	}
	return {
		id: row.id,
		collectionId: row.collection_id,
		collectionTitle: row.collection_title,
		joinCode: row.join_code,
		status: row.status,
		currentQuestionId: row.current_question_id,
		startedAt: iso(row.started_at),
		endedAt: row.ended_at === null ? null : iso(row.ended_at),
		// Milliseconds, as touchUpdatedAt moves it: every change shows in the string.
		updatedAt: iso(row.updated_at),
	};
}

export function toSessionState(session: Session): SessionState {
	return {
		sessionId: session.id,
		status: session.status,
		currentQuestionId: session.currentQuestionId,
		updatedAt: session.updatedAt,
	};
}

function requireOwner(ownerId: string): void {
	if (typeof ownerId !== "string" || ownerId === "") {
		throw new Error("live-sessions: an owner id is required");
	}
}

/**
 * Runs `statement` (which returns sessions rows as `changed`) and selects
 * what it returned with the collection's title, in one statement.
 */
function withTitle(statement: SQL): SQL {
	return sql`with changed as (${statement})
		select changed.id, changed.collection_id, ${collections.title} as collection_title, changed.join_code,
			changed.status, changed.current_question_id, coalesce(changed.started_at, changed.created_at) as started_at,
			changed.ended_at, changed.updated_at
		from changed join ${collections} on ${collections.id} = changed.collection_id`;
}

/** The owner's session `sessionId`, with its collection's title. A draft (never written by this store) is no session. */
function selectOwned(ownerId: string, sessionId: string): SQL {
	return withTitle(
		sql`select * from ${sessions} where ${sessions.id} = ${sessionId} and ${sessions.ownerId} = ${ownerId}
			and ${sessions.status} <> 'draft'`,
	);
}

/** The collection's session that has not ended, if the collection is the owner's. */
function selectUnended(ownerId: string, collectionId: string): SQL {
	return withTitle(
		sql`select * from ${sessions} where ${sessions.collectionId} = ${collectionId} and ${sessions.status} <> 'ended'
			and ${ownedCollection(ownerId, sessions.collectionId)}`,
	);
}

const isCode = (error: unknown, code: string, constraint?: string) => {
	const fields = driverError(error);
	return fields.code === code && (constraint === undefined || fields.constraint === constraint);
};

export function createLiveSessionStore(db: Db, options: LiveSessionStoreOptions = {}): LiveSessionStore {
	const drawJoinCode = options.newJoinCode ?? newJoinCode;

	async function rows(statement: SQL): Promise<Row[]> {
		return (await db.execute<Row>(statement)).rows;
	}

	/** `run`, with a malformed id as `onMalformed` and every unexpected failure safe to log (or a 503). */
	async function attempt<T>(operation: string, run: () => Promise<T>, onMalformed: () => T): Promise<T> {
		try {
			return await run();
		} catch (error) {
			if (
				error instanceof SessionNotFoundError ||
				error instanceof SessionEndedError ||
				error instanceof QuestionNotFoundError ||
				error instanceof CollectionNotFoundError ||
				error instanceof CollectionHasNoQuestionsError
			) {
				throw error;
			}
			if (isCode(error, INVALID_TEXT_REPRESENTATION)) {
				return onMalformed();
			}
			throw queryFailure(STORE, operation, error);
		}
	}

	async function get(ownerId: string, sessionId: string): Promise<Session | undefined> {
		const [row] = await rows(selectOwned(ownerId, sessionId));
		return row && toSession(row);
	}

	/**
	 * One INSERT that decides everything at once: the collection must be the
	 * owner's and have a question, and ON CONFLICT on the one-unended-session
	 * index turns a second start into "nothing inserted" (Postgres waits for a
	 * racing start to commit before deciding). Any other unique violation is
	 * the join code, which is drawn again. Undefined when nothing was inserted.
	 */
	async function insertLive(ownerId: string, collectionId: string): Promise<Session | undefined> {
		for (let draw = 1; ; draw++) {
			const joinCode = drawJoinCode();
			try {
				const [row] = await rows(
					withTitle(sql`insert into ${sessions} (owner_id, collection_id, join_code, status, started_at)
						select ${collections.ownerId}, ${collections.id}, ${joinCode}, 'live', now() from ${collections}
						where ${collections.id} = ${collectionId} and ${collections.ownerId} = ${ownerId}
							and exists (select 1 from ${questions} where ${questions.collectionId} = ${collections.id})
						on conflict (collection_id) where status <> 'ended' do nothing
						returning *`),
				);
				return row && toSession(row);
			} catch (error) {
				if (isCode(error, UNIQUE_VIOLATION, SESSIONS_JOIN_CODE_INDEX)) {
					if (draw < JOIN_CODE_ATTEMPTS) {
						continue;
					}
					throw new Error(`${STORE}: no free join code after ${JOIN_CODE_ATTEMPTS} draws`);
				}
				// The collection was deleted while the insert waited on its row.
				if (isCode(error, FOREIGN_KEY_VIOLATION, SESSIONS_COLLECTION_FK)) {
					throw new CollectionNotFoundError();
				}
				throw error;
			}
		}
	}

	/** Why nothing was inserted: the live session to return, or the error to throw. */
	async function whyNotInserted(ownerId: string, collectionId: string): Promise<Session | undefined> {
		const [found] = await db.execute<{ owned: boolean; has_questions: boolean }>(
			sql`select ${ownedCollection(ownerId, collectionId)} as owned,
				exists (select 1 from ${questions} where ${questions.collectionId} = ${collectionId}) as has_questions`,
		).then((result) => result.rows);
		if (!found?.owned) {
			throw new CollectionNotFoundError();
		}
		const [live] = await rows(selectUnended(ownerId, collectionId));
		if (live?.status === "draft") {
			// Only a row written outside this store; it holds the one-unended
			// index, so going round again could never insert.
			throw new Error(`${STORE}: a draft session blocks starting this collection`);
		}
		if (live) {
			return toSession(live);
		}
		if (!found.has_questions) {
			throw new CollectionHasNoQuestionsError();
		}
		// It ended between the insert and this read: go round again.
		return undefined;
	}

	/** Why an UPDATE of the owner's session matched nothing. */
	async function whyNotUpdated(ownerId: string, sessionId: string): Promise<Session> {
		const session = await get(ownerId, sessionId);
		if (!session) {
			throw new SessionNotFoundError();
		}
		return session;
	}

	return {
		async start(ownerId, collectionId) {
			requireOwner(ownerId);
			return attempt(
				"start",
				async () => {
					for (let round = 0; round < START_ATTEMPTS; round++) {
						const created = await insertLive(ownerId, collectionId);
						if (created) {
							return { session: created, created: true };
						}
						const live = await whyNotInserted(ownerId, collectionId);
						if (live) {
							return { session: live, created: false };
						}
					}
					throw new Error(`${STORE}: start kept colliding with sessions that ended`);
				},
				() => {
					throw new CollectionNotFoundError();
				},
			);
		},

		async get(ownerId, sessionId) {
			requireOwner(ownerId);
			return attempt("lookup", () => get(ownerId, sessionId), () => undefined);
		},

		async setCurrentQuestion(ownerId, sessionId, questionId) {
			requireOwner(ownerId);
			const notFound = () => {
				throw new SessionNotFoundError();
			};
			return attempt(
				"update",
				async () => {
					// The question must be one of the session's own collection: tied
					// through the row's collection_id in the same WHERE. A null
					// questionId closes the open question.
					const questionOfSession =
						questionId === null
							? sql`true`
							: sql`exists (select 1 from ${questions} where ${questions.id} = ${questionId}
								and ${questions.collectionId} = ${sessions.collectionId})`;
					let row: Row | undefined;
					try {
						[row] = await rows(
							withTitle(sql`update ${sessions}
								set current_question_id = ${questionId}, updated_at = ${touchUpdatedAt(sessions)}
								where ${sessions.id} = ${sessionId} and ${sessions.ownerId} = ${ownerId}
									and ${ownedCollection(ownerId, sessions.collectionId)}
									and ${sessions.status} = 'live' and ${questionOfSession}
								returning *`),
						);
					} catch (error) {
						// The question was deleted while the update waited on it.
						if (isCode(error, FOREIGN_KEY_VIOLATION, SESSIONS_CURRENT_QUESTION_FK)) {
							throw new QuestionNotFoundError();
						}
						throw error;
					}
					if (row) {
						return toSession(row);
					}
					const session = await whyNotUpdated(ownerId, sessionId);
					if (session.status === "ended") {
						throw new SessionEndedError();
					}
					throw new QuestionNotFoundError();
				},
				notFound,
			);
		},

		async end(ownerId, sessionId) {
			requireOwner(ownerId);
			return attempt(
				"end",
				async () => {
					const [row] = await rows(
						withTitle(sql`update ${sessions}
							set status = 'ended', ended_at = now(), current_question_id = null,
								updated_at = ${touchUpdatedAt(sessions)}
							where ${sessions.id} = ${sessionId} and ${sessions.ownerId} = ${ownerId}
								and ${ownedCollection(ownerId, sessions.collectionId)}
								and ${sessions.status} = 'live'
							returning *`),
					);
					// Ending an ended session changes nothing and answers it as it is.
					return row ? toSession(row) : whyNotUpdated(ownerId, sessionId);
				},
				() => {
					throw new SessionNotFoundError();
				},
			);
		},

		async state(ownerId, sessionId) {
			requireOwner(ownerId);
			return attempt(
				"lookup",
				async () => {
					const session = await get(ownerId, sessionId);
					return session && toSessionState(session);
				},
				() => undefined,
			);
		},
	};
}
