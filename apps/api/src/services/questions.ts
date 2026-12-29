import { and, asc, count, eq, exists, gt, isNull, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { callPlugin } from "@engageed/plugin-host";
import { QuestionContentError } from "@engageed/plugin-sdk";
import {
	MAX_QUESTIONS_PER_COLLECTION,
	questionEnvelopeSchema,
	type QuestionEnvelope,
	type QuestionInputEnvelope,
	UNKNOWN_QUESTION_TYPE,
} from "@engageed/shared";
import {
	collections,
	databaseNow,
	questions,
	responses,
	schema,
	sessionQuestions,
	sessions,
	touchUpdatedAt,
} from "@engageed/db";
import { installedRegistry, type ServerRegistry } from "../registry";
import { CollectionNotFoundError, ownedCollection } from "./collections";
import { driverError, INVALID_TEXT_REPRESENTATION, queryFailure } from "./pg-errors";

/** An expected refusal from the question store; the route maps each subclass to a response. */
export class QuestionStoreError extends Error {}

/** The collection already holds `MAX_QUESTIONS_PER_COLLECTION` questions. */
export class QuestionLimitError extends QuestionStoreError {
	constructor() {
		super("question limit reached");
		this.name = "QuestionLimitError";
	}
}

/** A session has the question open (`sessions.current_question_id`), so it cannot be changed or deleted. */
export class QuestionOpenInSessionError extends QuestionStoreError {
	constructor() {
		super("question is open in a session");
		this.name = "QuestionOpenInSessionError";
	}
}

/** A replacement whose `type` differs from the stored question's. */
export class QuestionTypeChangeError extends QuestionStoreError {
	constructor() {
		super("question type cannot change");
		this.name = "QuestionTypeChangeError";
	}
}

/**
 * The question's type is not one an installed plugin provides (ADR-015), so
 * it cannot be opened, shown to a student, answered, previewed or tallied.
 * A 409, never a 500.
 */
export class QuestionTypeUnavailableError extends Error {
	constructor() {
		super("question type is not installed");
		this.name = "QuestionTypeUnavailableError";
	}
}

/** A reorder whose ids are not exactly the collection's current questions. */
export class QuestionsChangedError extends QuestionStoreError {
	constructor() {
		super("questions changed");
		this.name = "QuestionsChangedError";
	}
}

/**
 * A stored question that does not parse: corrupt fields, or content its
 * type's plugin refuses (ADR-015). A 500. A type no installed plugin has is
 * not one: it reads back with its stored content. The message names the
 * question's id and the failing paths and issue codes, never the content.
 */
export class StoredQuestionInvalidError extends Error {
	constructor(questionId: string, issues: readonly { path: readonly PropertyKey[]; code: string }[]) {
		const where = issues
			.slice(0, 5)
			.map(({ path, code }) => `${path.map(String).join(".") || "(root)"}: ${code}`)
			.join("; ");
		super(`questions: stored question ${questionId} does not match its type's schema (${where})`);
		this.name = "StoredQuestionInvalidError";
	}
}

/**
 * A stored question whose content a newer version of its type's plugin
 * wrote (ADR-016), which the one installed cannot read. A 409: it is not
 * corrupt, and is readable again once that version is installed.
 */
export class StoredQuestionNeedsNewerPluginError extends StoredQuestionInvalidError {
	constructor(questionId: string) {
		super(questionId, [{ path: ["contentVersion"], code: "newer_than_plugin" }]);
		this.name = "StoredQuestionNeedsNewerPluginError";
	}
}

/** Whether content was stored by a newer version of its type's plugin than the one installed. False for a type that is not installed. */
export function needsNewerPlugin(registry: ServerRegistry, type: string, contentVersion: number): boolean {
	const plugin = registry.plugin(type);
	return plugin !== undefined && contentVersion > plugin.shared.contentVersion;
}

/** A question row as read, before the shared schema has checked it. */
export type QuestionRow = {
	id: string;
	collectionId: string;
	type: string;
	position: number;
	prompt: string;
	content: unknown;
	/** The plugin content version `content` was stored at (ADR-015); 1 when left out, as for every row stored before them. */
	contentVersion?: number;
	explanation: string;
	revealOnClose: boolean;
	hasResponses: boolean;
	inUse: boolean;
	createdAt: Date;
	updatedAt: Date;
};

/**
 * A stored question's content as its type's plugin reads it: upgraded from
 * the content version it was stored at, then parsed (ADR-015). Nothing is
 * written back. A type no installed plugin has gives the content as stored,
 * so its instructor can still see it. Throws `StoredQuestionInvalidError`
 * when the plugin refuses the content, and its subclass
 * `StoredQuestionNeedsNewerPluginError` when a newer version stored it.
 */
export function readStoredContent(
	registry: ServerRegistry,
	{ id, type, contentVersion = 1, content }: Pick<QuestionRow, "id" | "type" | "contentVersion" | "content">,
): unknown {
	const read = registry.readContent(type, contentVersion, content);
	if (read.status === "ok") {
		return read.value;
	}
	if (read.status === "unavailable") {
		return content;
	}
	if (needsNewerPlugin(registry, type, contentVersion)) {
		throw new StoredQuestionNeedsNewerPluginError(id);
	}
	// The plugin's issues may quote the content, so only where and why.
	throw new StoredQuestionInvalidError(id, [{ path: ["content"], code: "refused_by_plugin" }]);
}

/**
 * The API shape of a stored row, its content read by its type's plugin and
 * the rest validated with the shared envelope, so unvalidated JSON never
 * reaches a client. Throws `StoredQuestionInvalidError`.
 */
export function toQuestion(row: QuestionRow, registry: ServerRegistry = installedRegistry()): QuestionEnvelope {
	return toEnvelope(row, { content: readStoredContent(registry, row) });
}

/**
 * `toQuestion` for its instructor to look at, move or delete: content that
 * needs a newer plugin is given as stored, and the question marked, so the
 * rest of its collection stays within reach (ADR-016).
 */
export function toListedQuestion(row: QuestionRow, registry: ServerRegistry): QuestionEnvelope {
	if (needsNewerPlugin(registry, row.type, row.contentVersion ?? 1)) {
		return toEnvelope(row, { content: row.content, needsNewerPlugin: true });
	}
	return toQuestion(row, registry);
}

/**
 * The envelope of a stored question whose content its plugin refused, with
 * null in place of the content, so nothing of it reaches a client. Throws
 * `StoredQuestionInvalidError` when the rest of the row is refused too.
 */
export function toQuestionWithoutContent(row: QuestionRow): QuestionEnvelope {
	return toEnvelope(row, { content: null });
}

function toEnvelope(row: QuestionRow, read: Pick<QuestionEnvelope, "content" | "needsNewerPlugin">): QuestionEnvelope {
	const parsed = questionEnvelopeSchema.safeParse({
		id: row.id,
		collectionId: row.collectionId,
		type: row.type,
		position: row.position,
		prompt: row.prompt,
		...read,
		explanation: row.explanation,
		revealOnClose: row.revealOnClose,
		hasResponses: row.hasResponses,
		inUse: row.inUse,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	});
	if (!parsed.success) {
		throw new StoredQuestionInvalidError(row.id, parsed.error.issues);
	}
	return parsed.data;
}

/**
 * The questions of one collection, for its owner only. Every method takes the
 * owner's id and the collection id from the URL, and a question is reachable
 * only through the collection it belongs to and only when that collection is
 * the owner's: anything else behaves exactly as an unknown id. `input` has
 * been parsed with the shared input envelope and its content with its type's
 * input schema (`parseQuestionInput`). Nothing here names a type: each step
 * that depends on one asks the registry (ADR-015). `list`, `get` and
 * `reorder` mark a question whose content needs a newer plugin
 * (`needsNewerPlugin`), and `update` throws
 * `StoredQuestionNeedsNewerPluginError` for it.
 */
export type QuestionStore = {
	/** In position order. Throws `CollectionNotFoundError`. */
	list(ownerId: string, collectionId: string): Promise<QuestionEnvelope[]>;
	/**
	 * Appends a question. Throws `CollectionNotFoundError` or
	 * `QuestionLimitError`.
	 */
	create(ownerId: string, collectionId: string, input: QuestionInputEnvelope): Promise<QuestionEnvelope>;
	/** Undefined if there is no such question in that collection of this owner. */
	get(ownerId: string, collectionId: string, questionId: string): Promise<QuestionEnvelope | undefined>;
	/**
	 * Replaces the whole question: prompt, content, explanation and
	 * revealOnClose, the last two "" and false when `input` leaves them out.
	 * Position is unchanged. Undefined if not
	 * found. Throws `QuestionTypeChangeError`, `QuestionContentError` or
	 * `QuestionOpenInSessionError`.
	 */
	update(ownerId: string, collectionId: string, questionId: string, input: QuestionInputEnvelope): Promise<QuestionEnvelope | undefined>;
	/**
	 * Deletes the question, or hides it when a session has pinned it
	 * (ADR-010), and closes the gap in positions. False if not found. Throws
	 * `QuestionOpenInSessionError`.
	 */
	delete(ownerId: string, collectionId: string, questionId: string): Promise<boolean>;
	/**
	 * Puts the questions in the given order. Throws `CollectionNotFoundError`,
	 * or `QuestionsChangedError` unless `questionIds` is exactly the
	 * collection's current questions.
	 */
	reorder(ownerId: string, collectionId: string, questionIds: readonly string[]): Promise<QuestionEnvelope[]>;
};

const STORE = "questions";

type Db = NodePgDatabase<typeof schema>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Whether anyone has answered the question, as a column of a select from `questions`. */
export const hasResponses = exists(
	new QueryBuilder().select({ id: responses.id }).from(responses).where(eq(responses.questionId, questions.id)),
).mapWith(Boolean);

/**
 * Whether the question is on students' screens in a live session, as a
 * column of a select from `questions`. Ending a session clears its current
 * question, so an ended session never counts.
 */
export const inUse = exists(
	new QueryBuilder().select({ id: sessions.id }).from(sessions).where(eq(sessions.currentQuestionId, questions.id)),
).mapWith(Boolean);

const columns = {
	id: questions.id,
	collectionId: questions.collectionId,
	type: questions.type,
	position: questions.position,
	prompt: questions.prompt,
	content: questions.content,
	contentVersion: questions.contentVersion,
	explanation: questions.explanation,
	revealOnClose: questions.revealOnClose,
	hasResponses,
	inUse,
	createdAt: questions.createdAt,
	updatedAt: questions.updatedAt,
};

/** A question still in its collection: a hidden one (ADR-010) is to every route an unknown question. */
const visible = isNull(questions.deletedAt);

/** `questions.id = :qid AND questions.collection_id = :cid AND` the collection is the owner's: one condition, never split. */
const questionIn = (ownerId: string, collectionId: string, questionId: string) =>
	and(
		eq(questions.id, questionId),
		eq(questions.collectionId, collectionId),
		ownedCollection(ownerId, questions.collectionId),
		visible,
	);

/** Every visible question of collection :cid, if it is the owner's. */
const questionsOf = (ownerId: string, collectionId: string) =>
	and(eq(questions.collectionId, collectionId), ownedCollection(ownerId, questions.collectionId), visible);

/** Whether a session has pinned a version of the question, as a column of a select from `questions`. */
const pinned = exists(
	new QueryBuilder()
		.select({ questionId: sessionQuestions.questionId })
		.from(sessionQuestions)
		.where(eq(sessionQuestions.questionId, questions.id)),
).mapWith(Boolean);

/**
 * The first statement of every write: bumps the collection's `updatedAt` if
 * it is the owner's, which also row-locks it until the transaction ends. So
 * writes to one collection's questions run one at a time (positions and the
 * cap stay right under concurrency), the ownership check and the write are in
 * one transaction, and a write that is refused later rolls the bump back.
 */
async function lockOwnedCollection(tx: Tx, ownerId: string, collectionId: string): Promise<boolean> {
	const locked = await tx
		.update(collections)
		.set({ updatedAt: touchUpdatedAt(collections) })
		.where(and(eq(collections.id, collectionId), eq(collections.ownerId, ownerId)))
		.returning({ id: collections.id });
	return locked.length > 0;
}

/**
 * Throws `QuestionOpenInSessionError` while a session shows the question. A
 * separate statement after the caller has locked the question row, so under
 * READ COMMITTED it sees an open committed while the lock was awaited.
 */
async function refuseIfOpen(tx: Tx, questionId: string): Promise<void> {
	const open = await tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.currentQuestionId, questionId)).limit(1);
	if (open.length > 0) {
		throw new QuestionOpenInSessionError();
	}
}

function requireOwner(ownerId: string): void {
	if (typeof ownerId !== "string" || ownerId === "") {
		throw new Error("questions: an owner id is required");
	}
}

/**
 * Thrown inside a transaction when the question is not found, so that the
 * transaction (and its bump of the collection's `updatedAt`) rolls back;
 * `attempt` turns it into the operation's "not found" value.
 */
class RollbackNotFound extends Error {}

/** Runs one operation, passing expected refusals through and making everything else safe to log (or a 503). */
async function attempt<T>(
	operation: string,
	run: () => Promise<T>,
	onNotFound: () => T,
): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof RollbackNotFound) {
			return onNotFound();
		}
		if (
			error instanceof QuestionStoreError ||
			error instanceof QuestionContentError ||
			error instanceof CollectionNotFoundError ||
			error instanceof StoredQuestionInvalidError
		) {
			throw error;
		}
		// Postgres rejects a malformed UUID with 22P02: that is "not found", never a 500.
		if (driverError(error).code === INVALID_TEXT_REPRESENTATION) {
			return onNotFound();
		}
		throw queryFailure(STORE, operation, error);
	}
}

const collectionNotFound = (): never => {
	throw new CollectionNotFoundError();
};

/**
 * What an instructor sent as a question, the envelope and then its content
 * parsed by its type's plugin. Throws `QuestionContentError`: "Unknown
 * question type." for a type no installed plugin has, else the plugin's own
 * first message.
 */
export function parseQuestionInput(registry: ServerRegistry, input: QuestionInputEnvelope): QuestionInputEnvelope {
	const content = registry.parseContentInput(input.type, input.content);
	if (content.status === "unavailable") {
		throw new QuestionContentError(UNKNOWN_QUESTION_TYPE);
	}
	if (content.status === "invalid") {
		throw new QuestionContentError(content.issues[0] ?? UNKNOWN_QUESTION_TYPE);
	}
	return { ...input, content: content.value };
}

/**
 * The content to store for `input`, from its type's plugin, and the plugin's
 * content version to store beside it (ADR-015). `previous` is the stored
 * question being replaced, of the same type, as read back.
 */
function toStoredContent(
	registry: ServerRegistry,
	input: QuestionInputEnvelope,
	previous: QuestionEnvelope | undefined,
): { content: unknown; contentVersion: number } {
	const plugin = registry.plugin(input.type);
	if (plugin === undefined) {
		throw new QuestionContentError(UNKNOWN_QUESTION_TYPE);
	}
	const content = callPlugin(
		input.type,
		"storing a question",
		() => plugin.server.toStoredContent(input.content, previous?.content),
		QuestionContentError,
	);
	return { content, contentVersion: plugin.shared.contentVersion };
}

export type QuestionStoreOptions = {
	/** The installed plugins; the registry of the bundled `PLUGINS` when left out. */
	registry?: ServerRegistry;
};

export function createQuestionStore(db: Db, { registry = installedRegistry() }: QuestionStoreOptions = {}): QuestionStore {
	const read = (row: QuestionRow) => toQuestion(row, registry);
	const readListed = (row: QuestionRow) => toListedQuestion(row, registry);

	async function selectOne(tx: Tx | Db, ownerId: string, collectionId: string, questionId: string) {
		const [row] = await tx.select(columns).from(questions).where(questionIn(ownerId, collectionId, questionId)).limit(1);
		return row;
	}

	async function selectAll(tx: Tx | Db, ownerId: string, collectionId: string) {
		return tx
			.select(columns)
			.from(questions)
			.where(questionsOf(ownerId, collectionId))
			.orderBy(asc(questions.position), asc(questions.createdAt), asc(questions.id));
	}

	return {
		async list(ownerId, collectionId) {
			requireOwner(ownerId);
			return attempt(
				"list",
				async () => {
					const rows = await selectAll(db, ownerId, collectionId);
					if (rows.length === 0) {
						// "No questions" and "not your collection" must differ: only now look.
						const [found] = await db
							.select({ id: collections.id })
							.from(collections)
							.where(and(eq(collections.id, collectionId), eq(collections.ownerId, ownerId)))
							.limit(1);
						if (!found) {
							throw new CollectionNotFoundError();
						}
					}
					return rows.map(readListed);
				},
				collectionNotFound,
			);
		},

		async create(ownerId, collectionId, input) {
			requireOwner(ownerId);
			return attempt(
				"insert",
				() =>
					db.transaction(async (tx) => {
						if (!(await lockOwnedCollection(tx, ownerId, collectionId))) {
							throw new CollectionNotFoundError();
						}
						// Visible positions are contiguous from 0, so their count is the next
						// one, and hidden questions do not count toward the cap. The lock
						// above means no other write to this collection runs meanwhile.
						const [{ position }] = await tx
							.select({ position: count() })
							.from(questions)
							.where(and(eq(questions.collectionId, collectionId), visible));
						if (position >= MAX_QUESTIONS_PER_COLLECTION) {
							throw new QuestionLimitError();
						}
						// The owner's collection is locked above, so it is still theirs here.
						const [{ id }] = await tx
							.insert(questions)
							.values({
								collectionId,
								type: input.type,
								position,
								prompt: input.prompt,
								...toStoredContent(registry, input, undefined),
								explanation: input.explanation ?? "",
								revealOnClose: input.revealOnClose ?? false,
							})
							.returning({ id: questions.id });
						const row = await selectOne(tx, ownerId, collectionId, id);
						// Parsed inside the transaction: content that would not read back is never committed.
						return read(row);
					}),
				collectionNotFound,
			);
		},

		async get(ownerId, collectionId, questionId) {
			requireOwner(ownerId);
			return attempt(
				"lookup",
				async () => {
					const row = await selectOne(db, ownerId, collectionId, questionId);
					return row && readListed(row);
				},
				() => undefined,
			);
		},

		async update(ownerId, collectionId, questionId, input) {
			requireOwner(ownerId);
			return attempt(
				"update",
				() =>
					db.transaction(async (tx) => {
						if (!(await lockOwnedCollection(tx, ownerId, collectionId))) {
							throw new RollbackNotFound();
						}
						// FOR UPDATE conflicts with the KEY SHARE lock that opening the
						// question in a session takes on this row through its foreign key.
						// So an open already in flight makes this wait until it commits,
						// and one arriving later waits for us.
						const [locked] = await tx
							.select(columns)
							.from(questions)
							.where(questionIn(ownerId, collectionId, questionId))
							.for("update");
						if (!locked) {
							throw new RollbackNotFound();
						}
						const previous = read(locked);
						if (previous.type !== input.type) {
							throw new QuestionTypeChangeError();
						}
						await refuseIfOpen(tx, questionId);
						await tx
							.update(questions)
							.set({
								prompt: input.prompt,
								...toStoredContent(registry, input, previous),
								explanation: input.explanation ?? "",
								revealOnClose: input.revealOnClose ?? false,
								updatedAt: touchUpdatedAt(questions),
							})
							.where(questionIn(ownerId, collectionId, questionId));
						return read(await selectOne(tx, ownerId, collectionId, questionId));
					}),
				() => undefined,
			);
		},

		async delete(ownerId, collectionId, questionId) {
			requireOwner(ownerId);
			return attempt(
				"delete",
				() =>
					db.transaction(async (tx) => {
						if (!(await lockOwnedCollection(tx, ownerId, collectionId))) {
							throw new RollbackNotFound();
						}
						// FOR UPDATE waits for an open or a first pin in flight, which hold
						// this row FOR KEY SHARE through their foreign keys, and makes any
						// that arrive later wait for us.
						const [locked] = await tx
							.select({ position: questions.position })
							.from(questions)
							.where(questionIn(ownerId, collectionId, questionId))
							.for("update");
						if (!locked) {
							throw new RollbackNotFound();
						}
						await refuseIfOpen(tx, questionId);
						// Separate statements after the lock, so they see a pin committed while we waited.
						const [{ isPinned }] = await tx
							.select({ isPinned: pinned })
							.from(questions)
							.where(eq(questions.id, questionId));
						if (isPinned) {
							await tx
								.update(questions)
								.set({ deletedAt: databaseNow(), updatedAt: touchUpdatedAt(questions) })
								.where(questionIn(ownerId, collectionId, questionId));
						} else {
							await tx.delete(questions).where(questionIn(ownerId, collectionId, questionId));
						}
						await tx
							.update(questions)
							.set({ position: sql`${questions.position} - 1`, updatedAt: touchUpdatedAt(questions) })
							.where(and(questionsOf(ownerId, collectionId), gt(questions.position, locked.position)));
						return true;
					}),
				() => false,
			);
		},

		async reorder(ownerId, collectionId, questionIds) {
			requireOwner(ownerId);
			return attempt(
				"reorder",
				() =>
					db.transaction(async (tx) => {
						if (!(await lockOwnedCollection(tx, ownerId, collectionId))) {
							throw new CollectionNotFoundError();
						}
						const current = await tx
							.select({ id: questions.id, position: questions.position })
							.from(questions)
							.where(questionsOf(ownerId, collectionId));
						const wanted = questionIds.map((id) => id.toLowerCase());
						const known = new Map(current.map(({ id, position }) => [id, position]));
						if (
							wanted.length !== known.size ||
							new Set(wanted).size !== wanted.length ||
							!wanted.every((id) => known.has(id))
						) {
							throw new QuestionsChangedError();
						}
						// Only rows whose place changes are written, so only they get a new
						// updated_at. The collection is locked, so no other write interleaves.
						for (const [position, id] of wanted.entries()) {
							if (known.get(id) !== position) {
								await tx
									.update(questions)
									.set({ position, updatedAt: touchUpdatedAt(questions) })
									.where(and(eq(questions.id, id), questionsOf(ownerId, collectionId)));
							}
						}
						return (await selectAll(tx, ownerId, collectionId)).map(readListed);
					}),
				collectionNotFound,
			);
		},
	};
}
