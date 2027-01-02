import { randomInt } from "node:crypto";
import { and, asc, count, desc, eq, exists, getTableColumns, isNull, max, ne, not, or, type SQL, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { type AnyPgColumn, QueryBuilder } from "drizzle-orm/pg-core";
import {
	JOIN_CODE_ALPHABET,
	JOIN_CODE_LENGTH,
	SESSION_HISTORY_PAGE_SIZE,
	type QuestionEnvelope,
	type Session,
	type SessionHistoryResponse,
	type SessionPin,
	type SessionQaSettings,
	type SessionQuestion,
	type SessionState,
} from "@engageed/shared";
import {
	collections,
	databaseNow,
	participants,
	questions,
	questionVersions,
	responses,
	schema,
	sessionQuestions,
	sessions,
	SESSIONS_COLLECTION_FK,
	SESSIONS_CURRENT_QUESTION_FK,
	touchUpdatedAt,
} from "@engageed/db";
import { installedRegistry, type ServerRegistry } from "../registry";
import { CollectionNotFoundError, ownedCollection } from "./collections";
import { driverError, FOREIGN_KEY_VIOLATION, INVALID_TEXT_REPRESENTATION, queryFailure, UNIQUE_VIOLATION } from "./pg-errors";
import {
	hasResponses,
	inUse,
	needsNewerPlugin,
	type QuestionRow,
	QuestionTypeUnavailableError,
	StoredQuestionInvalidError,
	StoredQuestionNeedsNewerPluginError,
	toListedQuestion,
	toQuestionWithoutContent,
} from "./questions";
import { isQaSlotType, toSessionQaSettings, toSessionQaState } from "./session-qa";
import {
	decodeSessionHistoryCursor,
	encodeSessionHistoryCursor,
	type SessionHistoryPosition,
} from "./session-history-cursor";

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

/** The live session has no open question to close: nothing is on screen, or it is already closed. */
export class NoOpenQuestionError extends Error {
	constructor() {
		super("no open question");
		this.name = "NoOpenQuestionError";
	}
}

/** The live session has no closed question whose answer could be revealed or hidden: nothing is on screen, or it is open. */
export class NoClosedQuestionError extends Error {
	constructor() {
		super("no closed question");
		this.name = "NoClosedQuestionError";
	}
}

/** The question named is not the one on the live session's screen, or nothing is on screen (ADR-017). */
export class NoQuestionOnScreenError extends Error {
	constructor() {
		super("question not on screen");
		this.name = "NoQuestionOnScreenError";
	}
}

/** The question is not one of the session's collection (or does not exist). */
export class QuestionNotFoundError extends Error {
	constructor() {
		super("question not found");
		this.name = "QuestionNotFoundError";
	}
}

/** The cursor of a session history page is not one this API gave. */
export class InvalidSessionHistoryCursorError extends Error {
	constructor() {
		super("invalid session history cursor");
		this.name = "InvalidSessionHistoryCursorError";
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
 * exactly as one that does not exist. Every write authorises itself: the
 * owner and, for a question, its collection are in the WHERE of the update,
 * or of the locked read that a start's insert follows in one transaction, so
 * nothing can change between a check and the write.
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
	 * Puts `questionId` on screen open and not revealed (in place of whichever
	 * was there), or clears the screen with null. Throws `SessionNotFoundError`,
	 * `SessionEndedError`, `QuestionNotFoundError` or, for a question whose
	 * type no installed plugin provides, `QuestionTypeUnavailableError`
	 * (ADR-015), or `StoredQuestionNeedsNewerPluginError` when the version it
	 * would show needs a newer plugin (ADR-016), changing and pinning nothing.
	 */
	setCurrentQuestion(ownerId: string, sessionId: string, questionId: string | null): Promise<Session>;
	/**
	 * Closes the open question and keeps it on screen, its answer revealed
	 * exactly when the question's head has `revealOnClose` set (ADR-011). The
	 * question named must be the one on screen, so a stale page never closes
	 * another. Throws `SessionNotFoundError`, `SessionEndedError` or
	 * `NoOpenQuestionError`, changing nothing.
	 */
	closeQuestion(ownerId: string, sessionId: string, questionId: string): Promise<Session>;
	/**
	 * Reveals or hides the answer of the closed question on screen (ADR-011);
	 * asking for what is already so answers the session as it is, its
	 * `updatedAt` moved. The question named must be the one on screen, so a
	 * stale page never reveals another's answer. Throws `SessionNotFoundError`,
	 * `SessionEndedError` or `NoClosedQuestionError`, changing nothing.
	 */
	setAnswerRevealed(ownerId: string, sessionId: string, questionId: string, revealed: boolean): Promise<Session>;
	/**
	 * Shows or hides the class's results of the question on screen, open or
	 * closed, on the session's projectors (ADR-017); asking for what is already
	 * so answers the session as it is, its `updatedAt` moved. The question named
	 * must be the one on screen, so a stale page never shows another's results.
	 * Throws `SessionNotFoundError`, `SessionEndedError` or
	 * `NoQuestionOnScreenError`, changing nothing.
	 */
	setResultsShown(ownerId: string, sessionId: string, questionId: string, shown: boolean): Promise<Session>;
	/**
	 * Switches the live session's Q&A on or off and sets its limit (F18),
	 * leaving the question on screen as it is; setting what is already set
	 * answers the session with its `updatedAt` moved. Throws
	 * `SessionNotFoundError` or `SessionEndedError`, changing nothing.
	 */
	setQa(ownerId: string, sessionId: string, settings: SessionQaSettings): Promise<Session>;
	/** Ends the session and clears its screen; an ended session comes back unchanged. Throws `SessionNotFoundError`. */
	end(ownerId: string, sessionId: string): Promise<Session>;
	/** What watchers are told: undefined if there is no such session of this owner. */
	state(ownerId: string, sessionId: string): Promise<SessionState | undefined>;
	/**
	 * What watchers are told of a session this store has just given, from any
	 * of its methods: whether the question on screen is a Q&A slot (F18) comes
	 * from the statement that read or changed the session, so the state and the
	 * session always agree. Throws for a session object it did not give.
	 */
	stateOf(session: Session): SessionState;
	/**
	 * Each visible question the session has pinned, in collection order, with
	 * whether its head differs from the pinned version and whether anyone in
	 * the session has answered it (ADR-010). Throws `SessionNotFoundError`.
	 */
	pins(ownerId: string, sessionId: string): Promise<SessionPin[]>;
	/**
	 * One page of the owner's collection's sessions, live and ended, newest
	 * start first and then by id, after the page `cursor` came from (the
	 * first page without one). Throws `CollectionNotFoundError` first, so a
	 * collection that is not theirs never tells a good cursor from a bad
	 * one, then `InvalidSessionHistoryCursorError`.
	 */
	history(ownerId: string, collectionId: string, cursor?: string): Promise<SessionHistoryResponse>;
	/** Whether the collection is the owner's. */
	ownsCollection(ownerId: string, collectionId: string): Promise<boolean>;
	/**
	 * Every question the owner's session pinned, each as the version it
	 * pinned, in the order the session first showed them, with that order
	 * from 1 and the place each had in the collection then; a version whose
	 * content its plugin refuses is marked unreadable, with no content.
	 * Throws `SessionNotFoundError`.
	 */
	shownQuestions(ownerId: string, sessionId: string): Promise<SessionQuestion[]>;
};

export type LiveSessionStoreOptions = {
	/** Draws a join code; defaults to `newJoinCode`. */
	newJoinCode?: () => string;
	/** The installed plugins; the registry of the bundled `PLUGINS` when left out. */
	registry?: ServerRegistry;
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

/**
 * When the session started, to the millisecond a cursor can carry; a row
 * written without a start stands on its creation, as `toSession` has it.
 */
const shownStart = sql<Date>`date_trunc('milliseconds', coalesce(${sessions.startedAt}, ${sessions.createdAt}))`;

/** A correlated count of the rows of one table that belong to the session of the row. */
const countPerSession = (table: typeof participants | typeof sessionQuestions) =>
	sql<number>`(${new QueryBuilder().select({ value: count() }).from(table).where(eq(table.sessionId, sessions.id))})`.mapWith(Number);

/** The condition that a session comes after `position` in the history's order. */
const afterPosition = ({ startedAt, id }: SessionHistoryPosition) =>
	or(
		sql`${shownStart} < ${startedAt.toISOString()}::timestamptz`,
		and(sql`${shownStart} = ${startedAt.toISOString()}::timestamptz`, sql`${sessions.id} < ${id}::uuid`),
	);

type Db = NodePgDatabase<typeof schema>;

/** A session's columns with its collection's title, as the statements below return them. */
const sessionColumns = { ...getTableColumns(sessions), collectionTitle: collections.title };

type Row = typeof sessions.$inferSelect & { collectionTitle: string };

/** Null exactly when no question is on screen (ADR-011). */
export function toQuestionPhase(row: Pick<Row, "currentQuestionId" | "questionClosed">): Session["questionPhase"] {
	if (row.currentQuestionId === null) {
		return null;
	}
	return row.questionClosed ? "closed" : "open";
}

function toSession(row: Row): Session {
	if (row.status !== "live" && row.status !== "ended") {
		// Only a row written outside this store can be a draft.
		throw new Error(`${STORE}: session has status ${row.status}`);
	}
	return {
		id: row.id,
		collectionId: row.collectionId,
		collectionTitle: row.collectionTitle,
		joinCode: row.joinCode,
		status: row.status,
		currentQuestionId: row.currentQuestionId,
		questionPhase: toQuestionPhase(row),
		answerRevealed: row.answerRevealed,
		resultsShown: row.resultsShown,
		startedAt: (row.startedAt ?? row.createdAt).toISOString(),
		endedAt: row.endedAt === null ? null : row.endedAt.toISOString(),
		// Milliseconds, as touchUpdatedAt moves it: every change shows in the string.
		updatedAt: row.updatedAt.toISOString(),
		qa: toSessionQaSettings(row),
	};
}

/**
 * What watchers are told of a session (F18: with its Q&A state), given
 * whether the question on screen is a Q&A slot, as `isQaSlotType` decides
 * from the type of the version the session pinned for it.
 */
export function toSessionState(session: Session, onScreenSlot: boolean): SessionState {
	return {
		sessionId: session.id,
		status: session.status,
		currentQuestionId: session.currentQuestionId,
		questionPhase: session.questionPhase,
		answerRevealed: session.answerRevealed,
		resultsShown: session.resultsShown,
		updatedAt: session.updatedAt,
		qa: toSessionQaState(session, { slot: onScreenSlot, phase: session.questionPhase }),
	};
}

/**
 * The type of the version a session pinned for the question it has on
 * screen, as a column of a select from `sessions`: null when nothing is on
 * screen. One statement reads the session and the pin from one snapshot, so
 * use it only in a read that locks nothing; a locked read follows up with
 * `pinnedType`, which then sees the pin committed while it waited.
 */
export const onScreenType = sql<string | null>`(${new QueryBuilder()
	.select({ type: questionVersions.type })
	.from(sessionQuestions)
	.innerJoin(questionVersions, eq(questionVersions.id, sessionQuestions.questionVersionId))
	.where(and(eq(sessionQuestions.sessionId, sessions.id), eq(sessionQuestions.questionId, sessions.currentQuestionId)))})`;

/**
 * The type of the version the session pinned for `questionId`, or null when
 * it is null or the session never pinned it. Run after the statement that
 * locked or changed the session row, in its transaction: nothing can then
 * move the question on screen or its pin.
 */
export async function pinnedType(
	executor: Pick<Db, "select">,
	sessionId: string,
	questionId: string | null,
): Promise<string | null> {
	if (questionId === null) {
		return null;
	}
	const [pin] = await executor
		.select({ type: questionVersions.type })
		.from(sessionQuestions)
		.innerJoin(questionVersions, eq(questionVersions.id, sessionQuestions.questionVersionId))
		.where(and(eq(sessionQuestions.sessionId, sessionId), eq(sessionQuestions.questionId, questionId)));
	return pin?.type ?? null;
}

function requireOwner(ownerId: string): void {
	if (typeof ownerId !== "string" || ownerId === "") {
		throw new Error("live-sessions: an owner id is required");
	}
}

/** A question still in its collection; a hidden one (ADR-010) cannot be opened and does not count. */
const visible = isNull(questions.deletedAt);

/** True when the collection (a value or a column) has at least one visible question. */
const hasQuestions = (collectionId: string | AnyPgColumn) =>
	exists(
		new QueryBuilder()
			.select({ id: questions.id })
			.from(questions)
			.where(and(eq(questions.collectionId, collectionId), visible)),
	);

/**
 * The WHERE of an UPDATE of the owner's live session, joined FROM its
 * collection so that the update returns the collection's title: the owner is
 * checked on both rows in the update itself.
 */
const ownedLiveSession = (ownerId: string, sessionId: string) =>
	and(
		eq(sessions.id, sessionId),
		eq(sessions.ownerId, ownerId),
		eq(collections.id, sessions.collectionId),
		eq(collections.ownerId, ownerId),
		eq(sessions.status, "live"),
	);

/**
 * True when the head of the session's question on screen has `revealOnClose`
 * set, read in the closing UPDATE itself (ADR-011). The head cannot change
 * under it: a question on screen is locked.
 */
const revealsOnClose = exists(
	new QueryBuilder()
		.select({ id: questions.id })
		.from(questions)
		.where(
			and(
				eq(questions.id, sessions.currentQuestionId),
				eq(questions.collectionId, sessions.collectionId),
				eq(questions.revealOnClose, true),
			),
		),
);

/**
 * Every move that puts a question on screen or clears it leaves it open and
 * not revealed (ADR-011), with its results hidden from the projectors (ADR-017).
 */
const screenReset = { questionClosed: false, answerRevealed: false, resultsShown: false };

const isCode = (error: unknown, code: string, constraint?: string) => {
	const fields = driverError(error);
	return fields.code === code && (constraint === undefined || fields.constraint === constraint);
};

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * True when the version (a select joined to its question) has the head's
 * text: the same type, prompt, content, content version (ADR-015) and
 * explanation, the content compared as jsonb so key order does not matter
 * (ADR-010). Not `reveal_on_close`,
 * which is never versioned (ADR-011). Not `updated_at`, which reordering and
 * deleting another question also move.
 */
export const versionMatchesHead = and(
	eq(questionVersions.type, questions.type),
	eq(questionVersions.prompt, questions.prompt),
	eq(questionVersions.content, questions.content),
	eq(questionVersions.contentVersion, questions.contentVersion),
	eq(questionVersions.explanation, questions.explanation),
) as SQL;

/**
 * Pins the version of `questionId` that the session shows (ADR-010), in the
 * transaction that has just opened it and so holds the session row. The
 * question row is locked first, so racing opens and an edit of the question
 * queue on it and a question gets one version per change. The first open
 * pins the latest version, or a new one when the head's text differs from
 * it. A reopen moves the pin, when the head differs from the pinned version,
 * only while nobody in the session has answered the question; answers hold
 * the session row FOR SHARE (ADR-009), so none can arrive meanwhile. A
 * question whose type no installed plugin provides throws
 * `QuestionTypeUnavailableError`, which rolls the open back (ADR-015), and
 * so does `StoredQuestionNeedsNewerPluginError` when the version to show,
 * the kept pin's or else the head's, needs a newer plugin (ADR-016).
 *
 * The first open also records when the session showed the question, after
 * every question it has shown so far, and the question's place in its
 * collection then; a reopen never changes either. The update that opened the
 * question holds the session row until the transaction ends, so two opens in
 * one session take their turns and the second reads the first one's pin.
 *
 * Gives the type of the version it pins, or keeps pinned, for the Q&A state
 * (F18).
 */
async function pinVersion(
	tx: Transaction,
	registry: ServerRegistry,
	ownerId: string,
	session: Row,
	questionId: string,
): Promise<string> {
	const [found] = await tx
		.select({
			position: questions.position,
			type: questions.type,
			prompt: questions.prompt,
			content: questions.content,
			contentVersion: questions.contentVersion,
			explanation: questions.explanation,
		})
		.from(questions)
		.where(
			and(
				eq(questions.id, questionId),
				eq(questions.collectionId, session.collectionId),
				ownedCollection(ownerId, questions.collectionId),
				// Read after the lock is granted, so a hide committed meanwhile refuses the open.
				visible,
			),
		)
		.for("no key update");
	if (!found) {
		throw new QuestionNotFoundError();
	}
	const { position, ...head } = found;
	if (registry.plugin(head.type) === undefined) {
		throw new QuestionTypeUnavailableError();
	}
	const ofThisSession = and(eq(sessionQuestions.sessionId, session.id), eq(sessionQuestions.questionId, questionId));
	const answered = exists(
		new QueryBuilder()
			.select({ id: responses.id })
			.from(responses)
			.where(and(eq(responses.sessionId, session.id), eq(responses.questionId, questionId))),
	);
	const [pin] = await tx
		.select({
			current: versionMatchesHead.mapWith(Boolean),
			answered: answered.mapWith(Boolean),
			contentVersion: questionVersions.contentVersion,
			type: questionVersions.type,
		})
		.from(sessionQuestions)
		.innerJoin(questionVersions, eq(questionVersions.id, sessionQuestions.questionVersionId))
		.innerJoin(questions, eq(questions.id, sessionQuestions.questionId))
		.where(ofThisSession);
	const isPinKept = pin !== undefined && (pin.current || pin.answered);
	if (needsNewerPlugin(registry, head.type, isPinKept ? pin.contentVersion : head.contentVersion)) {
		throw new StoredQuestionNeedsNewerPluginError(questionId);
	}
	if (isPinKept) {
		return pin.type;
	}
	const [latest] = await tx
		.select({ id: questionVersions.id, number: questionVersions.number, current: versionMatchesHead.mapWith(Boolean) })
		.from(questionVersions)
		.innerJoin(questions, eq(questions.id, questionVersions.questionId))
		.where(eq(questionVersions.questionId, questionId))
		.orderBy(desc(questionVersions.number))
		.limit(1);
	let versionId = latest?.current ? latest.id : undefined;
	if (versionId === undefined) {
		[{ id: versionId }] = await tx
			.insert(questionVersions)
			.values({ questionId, collectionId: session.collectionId, number: (latest?.number ?? 0) + 1, ...head })
			.returning({ id: questionVersions.id });
	}
	if (pin) {
		await tx
			.update(sessionQuestions)
			.set({ questionVersionId: versionId })
			.where(and(ofThisSession, not(answered)));
	} else {
		const [{ lastShown }] = await tx
			.select({ lastShown: max(sessionQuestions.shownSequence) })
			.from(sessionQuestions)
			.where(eq(sessionQuestions.sessionId, session.id));
		await tx.insert(sessionQuestions).values({
			sessionId: session.id,
			collectionId: session.collectionId,
			questionId,
			questionVersionId: versionId,
			shownSequence: (lastShown ?? 0) + 1,
			positionWhenShown: position,
		});
	}
	// The latest version matched the head, or a new one was made from it.
	return head.type;
}

export function createLiveSessionStore(db: Db, options: LiveSessionStoreOptions = {}): LiveSessionStore {
	const drawJoinCode = options.newJoinCode ?? newJoinCode;
	const registry = options.registry ?? installedRegistry();
	/**
	 * The type of the version each session this store gave has on screen,
	 * read by the statement that gave it, for `stateOf` (F18). Keyed by the
	 * object, so it goes when the request that holds it does.
	 */
	const onScreenTypes = new WeakMap<Session, string | null>();

	/** The session of a row, remembered with the type of what it has on screen. */
	function given(row: Row, type: string | null): Session {
		const session = toSession(row);
		onScreenTypes.set(session, type);
		return session;
	}

	/** `run`, with a malformed id as `onMalformed` and every unexpected failure safe to log (or a 503). */
	async function attempt<T>(operation: string, run: () => Promise<T>, onMalformed: () => T): Promise<T> {
		try {
			return await run();
		} catch (error) {
			if (
				error instanceof SessionNotFoundError ||
				error instanceof SessionEndedError ||
				error instanceof NoOpenQuestionError ||
				error instanceof NoClosedQuestionError ||
				error instanceof NoQuestionOnScreenError ||
				error instanceof QuestionNotFoundError ||
				error instanceof CollectionNotFoundError ||
				error instanceof CollectionHasNoQuestionsError ||
				error instanceof InvalidSessionHistoryCursorError ||
				error instanceof QuestionTypeUnavailableError ||
				error instanceof StoredQuestionNeedsNewerPluginError
			) {
				throw error;
			}
			if (isCode(error, INVALID_TEXT_REPRESENTATION)) {
				return onMalformed();
			}
			throw queryFailure(STORE, operation, error);
		}
	}

	/** True when the collection is the owner's, decided by the ownership condition the other statements share. */
	async function ownsCollection(ownerId: string, collectionId: string): Promise<boolean> {
		const rows = await db
			.select({ id: collections.id })
			.from(collections)
			.where(and(eq(collections.id, collectionId), ownedCollection(ownerId, collections.id)));
		return rows.length > 0;
	}

	/**
	 * A pinned version as its instructor's review lists it: as the question
	 * store would list it, or, when its plugin refuses the stored content,
	 * marked unreadable with no content, so one such version never fails the
	 * whole list and its content is never sent or logged.
	 */
	function shownEnvelope(stored: QuestionRow): { question: QuestionEnvelope; unreadable: boolean } {
		try {
			return { question: toListedQuestion(stored, registry), unreadable: false };
		} catch (error) {
			if (error instanceof StoredQuestionInvalidError && !(error instanceof StoredQuestionNeedsNewerPluginError)) {
				return { question: toQuestionWithoutContent(stored), unreadable: true };
			}
			throw error;
		}
	}

	/** What watchers are told of a session this store gave (F18), asking the registry now whether its question on screen is a slot. */
	function toSessionStateOf(session: Session): SessionState {
		if (!onScreenTypes.has(session)) {
			throw new Error(`${STORE}: asked for the state of a session this store did not give`);
		}
		return toSessionState(session, isQaSlotType(registry, onScreenTypes.get(session) ?? null));
	}

	/** A correlated count of this session's responses to the question of the row. */
	function countPerQuestion() {
		return sql<number>`(${new QueryBuilder()
			.select({ value: count() })
			.from(responses)
			.where(and(eq(responses.sessionId, sessionQuestions.sessionId), eq(responses.questionId, sessionQuestions.questionId)))})`.mapWith(
			Number,
		);
	}

	/** The owner's session `sessionId`, with its collection's title. A draft (never written by this store) is no session. */
	async function get(ownerId: string, sessionId: string): Promise<Session | undefined> {
		const [found] = await db
			.select({ ...sessionColumns, onScreenType })
			.from(sessions)
			.innerJoin(collections, eq(collections.id, sessions.collectionId))
			.where(and(eq(sessions.id, sessionId), eq(sessions.ownerId, ownerId), ne(sessions.status, "draft")));
		if (!found) {
			return undefined;
		}
		const { onScreenType: type, ...row } = found;
		return given(row, type);
	}

	/**
	 * Runs an UPDATE of the owner's session and gives the session it returns,
	 * with the type its question on screen pinned, read in the same
	 * transaction after the update: the row is then locked, so nothing can
	 * move the question or its pin, and a pin committed while the update
	 * waited is seen (F18). Undefined when the update matched nothing.
	 */
	async function updated(update: (tx: Transaction) => Promise<Row[]>): Promise<Session | undefined> {
		return db.transaction(async (tx) => {
			const [row] = await update(tx);
			return row && given(row, await pinnedType(tx, row.id, row.currentQuestionId));
		});
	}

	/**
	 * One transaction that decides everything at once. It reads the owner's
	 * collection, if it has a question, FOR KEY SHARE (as the insert's foreign
	 * key would), so the collection cannot be deleted before the commit. ON
	 * CONFLICT on the one-unended-session index then turns a second start into
	 * "nothing inserted" (Postgres waits for a racing start to commit before
	 * deciding). Any other unique violation is the join code, which is drawn
	 * again. Undefined when nothing was inserted.
	 */
	async function insertLive(ownerId: string, collectionId: string): Promise<Session | undefined> {
		for (let draw = 1; ; draw++) {
			const joinCode = drawJoinCode();
			try {
				return await db.transaction(async (tx) => {
					const [collection] = await tx
						.select({ title: collections.title })
						.from(collections)
						.where(and(eq(collections.id, collectionId), eq(collections.ownerId, ownerId), hasQuestions(collections.id)))
						.for("key share");
					if (!collection) {
						return undefined;
					}
					const [row] = await tx
						.insert(sessions)
						.values({ ownerId, collectionId, joinCode, status: "live", startedAt: databaseNow() })
						.onConflictDoNothing({ target: sessions.collectionId, where: ne(sessions.status, "ended") })
						.returning();
					// A new session has nothing on screen.
					return row && given({ ...row, collectionTitle: collection.title }, null);
				});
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
		const [found] = await db
			.select({ hasQuestions: hasQuestions(collections.id).mapWith(Boolean) })
			.from(collections)
			.where(and(eq(collections.id, collectionId), eq(collections.ownerId, ownerId)));
		if (!found) {
			throw new CollectionNotFoundError();
		}
		const [live] = await db
			.select({ ...sessionColumns, onScreenType })
			.from(sessions)
			.innerJoin(collections, eq(collections.id, sessions.collectionId))
			.where(and(eq(sessions.collectionId, collectionId), ne(sessions.status, "ended"), eq(collections.ownerId, ownerId)));
		if (live?.status === "draft") {
			// Only a row written outside this store; it holds the one-unended
			// index, so going round again could never insert.
			throw new Error(`${STORE}: a draft session blocks starting this collection`);
		}
		if (live) {
			const { onScreenType: type, ...row } = live;
			return given(row, type);
		}
		if (!found.hasQuestions) {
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
					// questionId clears the screen.
					const questionOfSession =
						questionId === null
							? undefined
							: exists(
									new QueryBuilder()
										.select({ id: questions.id })
										.from(questions)
										.where(and(eq(questions.id, questionId), eq(questions.collectionId, sessions.collectionId), visible)),
								);
					const opened = await db.transaction(async (tx) => {
						let row: Row | undefined;
						try {
							[row] = await tx
								.update(sessions)
								.set({ currentQuestionId: questionId, ...screenReset, updatedAt: touchUpdatedAt(sessions) })
								.from(collections)
								.where(and(ownedLiveSession(ownerId, sessionId), questionOfSession))
								.returning(sessionColumns);
						} catch (error) {
							// The question was deleted while the update waited on it.
							if (isCode(error, FOREIGN_KEY_VIOLATION, SESSIONS_CURRENT_QUESTION_FK)) {
								throw new QuestionNotFoundError();
							}
							throw error;
						}
						if (!row) {
							return undefined;
						}
						// What the session now shows: the version just pinned, or nothing.
						return given(row, questionId === null ? null : await pinVersion(tx, registry, ownerId, row, questionId));
					});
					if (opened) {
						return opened;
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

		async closeQuestion(ownerId, sessionId, questionId) {
			requireOwner(ownerId);
			const notFound = () => {
				throw new SessionNotFoundError();
			};
			return attempt(
				"close",
				async () => {
					const closed = await updated((tx) =>
						tx
							.update(sessions)
							.set({ questionClosed: true, answerRevealed: revealsOnClose, updatedAt: touchUpdatedAt(sessions) })
							.from(collections)
							.where(and(ownedLiveSession(ownerId, sessionId), eq(sessions.currentQuestionId, questionId), eq(sessions.questionClosed, false)))
							.returning(sessionColumns),
					);
					if (closed) {
						return closed;
					}
					const session = await whyNotUpdated(ownerId, sessionId);
					if (session.status === "ended") {
						throw new SessionEndedError();
					}
					throw new NoOpenQuestionError();
				},
				notFound,
			);
		},

		async setAnswerRevealed(ownerId, sessionId, questionId, revealed) {
			requireOwner(ownerId);
			const notFound = () => {
				throw new SessionNotFoundError();
			};
			return attempt(
				"reveal",
				async () => {
					const changed = await updated((tx) =>
						tx
							.update(sessions)
							.set({ answerRevealed: revealed, updatedAt: touchUpdatedAt(sessions) })
							.from(collections)
							.where(and(ownedLiveSession(ownerId, sessionId), eq(sessions.currentQuestionId, questionId), eq(sessions.questionClosed, true)))
							.returning(sessionColumns),
					);
					if (changed) {
						return changed;
					}
					const session = await whyNotUpdated(ownerId, sessionId);
					if (session.status === "ended") {
						throw new SessionEndedError();
					}
					throw new NoClosedQuestionError();
				},
				notFound,
			);
		},

		async setResultsShown(ownerId, sessionId, questionId, shown) {
			requireOwner(ownerId);
			return attempt(
				"results-shown",
				async () => {
					const changed = await updated((tx) =>
						tx
							.update(sessions)
							.set({ resultsShown: shown, updatedAt: touchUpdatedAt(sessions) })
							.from(collections)
							.where(and(ownedLiveSession(ownerId, sessionId), eq(sessions.currentQuestionId, questionId)))
							.returning(sessionColumns),
					);
					if (changed) {
						return changed;
					}
					const session = await whyNotUpdated(ownerId, sessionId);
					if (session.status === "ended") {
						throw new SessionEndedError();
					}
					throw new NoQuestionOnScreenError();
				},
				() => {
					throw new SessionNotFoundError();
				},
			);
		},

		async setQa(ownerId, sessionId, { enabled, perMinute }) {
			requireOwner(ownerId);
			return attempt(
				"qa",
				async () => {
					const changed = await updated((tx) =>
						tx
							.update(sessions)
							.set({ qaEnabled: enabled, qaPerMinute: perMinute, updatedAt: touchUpdatedAt(sessions) })
							.from(collections)
							.where(ownedLiveSession(ownerId, sessionId))
							.returning(sessionColumns),
					);
					if (changed) {
						return changed;
					}
					const session = await whyNotUpdated(ownerId, sessionId);
					if (session.status === "ended") {
						throw new SessionEndedError();
					}
					// Only a live session of another owner's collection, which its foreign key rules out.
					throw new SessionNotFoundError();
				},
				() => {
					throw new SessionNotFoundError();
				},
			);
		},

		async end(ownerId, sessionId) {
			requireOwner(ownerId);
			return attempt(
				"end",
				async () => {
					const [row] = await db
						.update(sessions)
						.set({ status: "ended", endedAt: databaseNow(), currentQuestionId: null, ...screenReset, updatedAt: touchUpdatedAt(sessions) })
						.from(collections)
						.where(ownedLiveSession(ownerId, sessionId))
						.returning(sessionColumns);
					// Ending an ended session changes nothing and answers it as it is.
					// Ending clears the screen, so nothing is on it.
					return row ? given(row, null) : whyNotUpdated(ownerId, sessionId);
				},
				() => {
					throw new SessionNotFoundError();
				},
			);
		},

		async pins(ownerId, sessionId) {
			requireOwner(ownerId);
			const notFound = () => {
				throw new SessionNotFoundError();
			};
			return attempt(
				"pins",
				async () => {
					if (!(await get(ownerId, sessionId))) {
						throw new SessionNotFoundError();
					}
					const answeredInSession = exists(
						new QueryBuilder()
							.select({ id: responses.id })
							.from(responses)
							.where(and(eq(responses.sessionId, sessionQuestions.sessionId), eq(responses.questionId, sessionQuestions.questionId))),
					);
					return db
						.select({
							questionId: sessionQuestions.questionId,
							editedSincePinned: not(versionMatchesHead).mapWith(Boolean),
							answeredInSession: answeredInSession.mapWith(Boolean),
						})
						.from(sessionQuestions)
						.innerJoin(sessions, eq(sessions.id, sessionQuestions.sessionId))
						.innerJoin(questionVersions, eq(questionVersions.id, sessionQuestions.questionVersionId))
						.innerJoin(questions, eq(questions.id, sessionQuestions.questionId))
						.where(and(eq(sessionQuestions.sessionId, sessionId), eq(sessions.ownerId, ownerId), visible))
						.orderBy(asc(questions.position), asc(questions.id));
				},
				notFound,
			);
		},

		async history(ownerId, collectionId, cursor) {
			requireOwner(ownerId);
			return attempt(
				"history",
				async () => {
					if (!(await ownsCollection(ownerId, collectionId))) {
						throw new CollectionNotFoundError();
					}
					const position = cursor === undefined ? undefined : decodeSessionHistoryCursor(cursor);
					if (cursor !== undefined && position === undefined) {
						throw new InvalidSessionHistoryCursorError();
					}
					const rows = await db
						.select({
							id: sessions.id,
							status: sessions.status,
							startedAt: shownStart.mapWith(sessions.createdAt),
							endedAt: sessions.endedAt,
							participantCount: countPerSession(participants),
							shownQuestionCount: countPerSession(sessionQuestions),
						})
						.from(sessions)
						.where(
							and(
								eq(sessions.collectionId, collectionId),
								ownedCollection(ownerId, sessions.collectionId),
								ne(sessions.status, "draft"),
								position && afterPosition(position),
							),
						)
						.orderBy(desc(shownStart), desc(sessions.id))
						// One more than a page, to know whether there is a next one.
						.limit(SESSION_HISTORY_PAGE_SIZE + 1);
					const page = rows.slice(0, SESSION_HISTORY_PAGE_SIZE);
					const last = page[page.length - 1];
					return {
						sessions: page.map((row) => ({
							id: row.id,
							status: row.status === "live" ? ("live" as const) : ("ended" as const),
							startedAt: row.startedAt.toISOString(),
							endedAt: row.endedAt?.toISOString() ?? null,
							participantCount: row.participantCount,
							shownQuestionCount: row.shownQuestionCount,
						})),
						nextCursor:
							rows.length > SESSION_HISTORY_PAGE_SIZE && last
								? encodeSessionHistoryCursor({ startedAt: last.startedAt, id: last.id })
								: null,
					};
				},
				() => {
					throw new CollectionNotFoundError();
				},
			);
		},

		ownsCollection(ownerId, collectionId) {
			requireOwner(ownerId);
			return attempt("lookup", () => ownsCollection(ownerId, collectionId), () => false);
		},

		async shownQuestions(ownerId, sessionId) {
			requireOwner(ownerId);
			return attempt(
				"shown-questions",
				async () => {
					if (!(await get(ownerId, sessionId))) {
						throw new SessionNotFoundError();
					}
					const answers = countPerQuestion();
					const rows = await db
						.select({
							question: getTableColumns(questions),
							version: {
								type: questionVersions.type,
								prompt: questionVersions.prompt,
								content: questionVersions.content,
								contentVersion: questionVersions.contentVersion,
								explanation: questionVersions.explanation,
								updatedAt: questionVersions.createdAt,
							},
							responseCount: answers,
							// As the results route's lookup of the question gives them.
							hasResponses,
							inUse,
							positionWhenShown: sessionQuestions.positionWhenShown,
						})
						.from(sessionQuestions)
						.innerJoin(sessions, eq(sessions.id, sessionQuestions.sessionId))
						.innerJoin(questionVersions, eq(questionVersions.id, sessionQuestions.questionVersionId))
						.innerJoin(questions, eq(questions.id, sessionQuestions.questionId))
						.where(and(eq(sessionQuestions.sessionId, sessionId), eq(sessions.ownerId, ownerId)))
						// Pins stored before the order was all hold 0, and stand in question id order.
						.orderBy(asc(sessionQuestions.shownSequence), asc(sessionQuestions.questionId));
					return rows.map((row, index) => {
						const shown = shownEnvelope({ ...row.question, ...row.version, hasResponses: row.hasResponses, inUse: row.inUse });
						return {
							question: shown.question,
							unreadable: shown.unreadable,
							deleted: row.question.deletedAt !== null,
							responseCount: row.responseCount,
							shownOrder: index + 1,
							positionWhenShown: row.positionWhenShown,
						};
					});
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
					return session && toSessionStateOf(session);
				},
				() => undefined,
			);
		},

		stateOf(session) {
			return toSessionStateOf(session);
		},
	};
}
