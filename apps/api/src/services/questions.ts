import { and, asc, eq, getTableName, gt, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { MAX_QUESTIONS_PER_COLLECTION, questionSchema, type Question, type QuestionInput } from "@engageed/shared";
import * as schema from "../db/schema";
import {
	collections,
	questions,
	responses,
	RESPONSES_QUESTION_FK,
	sessions,
	SESSIONS_CURRENT_QUESTION_FK,
} from "../db/schema";
import { touchUpdatedAt } from "../db/timestamps";
import { QuestionContentError, toStoredContent } from "../question-types";
import { CollectionNotFoundError, ownedCollection } from "./collections";
import { driverError, FOREIGN_KEY_VIOLATION, INVALID_TEXT_REPRESENTATION, queryFailure } from "./pg-errors";

/** An expected refusal from the question store; the route maps each subclass to a response. */
export class QuestionStoreError extends Error {}

/** The collection already holds `MAX_QUESTIONS_PER_COLLECTION` questions. */
export class QuestionLimitError extends QuestionStoreError {
	constructor() {
		super("question limit reached");
		this.name = "QuestionLimitError";
	}
}

/** A response references the question, so it can no longer be changed or deleted. */
export class QuestionHasResponsesError extends QuestionStoreError {
	constructor() {
		super("question has responses");
		this.name = "QuestionHasResponsesError";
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

/** A reorder whose ids are not exactly the collection's current questions. */
export class QuestionsChangedError extends QuestionStoreError {
	constructor() {
		super("questions changed");
		this.name = "QuestionsChangedError";
	}
}

/**
 * A stored question that does not parse with the shared schema: corrupt
 * content, or a type this server does not know. A 500. The message names the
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

/** A question row as read, before the shared schema has checked it. */
export type QuestionRow = {
	id: string;
	collectionId: string;
	type: string;
	position: number;
	prompt: string;
	content: unknown;
	hasResponses: boolean;
	createdAt: Date;
	updatedAt: Date;
};

/**
 * The API shape of a stored row, validated with the shared stored schema, so
 * unvalidated JSON never reaches a client. Throws `StoredQuestionInvalidError`.
 */
export function toQuestion(row: QuestionRow): Question {
	const parsed = questionSchema.safeParse({
		id: row.id,
		collectionId: row.collectionId,
		type: row.type,
		position: row.position,
		prompt: row.prompt,
		content: row.content,
		hasResponses: row.hasResponses,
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
 * been parsed with the shared input schema. Nothing here is type-specific;
 * see question-types/.
 */
export type QuestionStore = {
	/** In position order. Throws `CollectionNotFoundError`. */
	list(ownerId: string, collectionId: string): Promise<Question[]>;
	/**
	 * Appends a question. Throws `CollectionNotFoundError` or
	 * `QuestionLimitError`.
	 */
	create(ownerId: string, collectionId: string, input: QuestionInput): Promise<Question>;
	/** Undefined if there is no such question in that collection of this owner. */
	get(ownerId: string, collectionId: string, questionId: string): Promise<Question | undefined>;
	/**
	 * Replaces prompt and content; position is unchanged. Undefined if not
	 * found. Throws `QuestionTypeChangeError`, `QuestionContentError`,
	 * `QuestionHasResponsesError` or `QuestionOpenInSessionError`.
	 */
	update(ownerId: string, collectionId: string, questionId: string, input: QuestionInput): Promise<Question | undefined>;
	/**
	 * Deletes the question and closes the gap in positions. False if not
	 * found. Throws `QuestionHasResponsesError` or `QuestionOpenInSessionError`.
	 */
	delete(ownerId: string, collectionId: string, questionId: string): Promise<boolean>;
	/**
	 * Puts the questions in the given order. Throws `CollectionNotFoundError`,
	 * or `QuestionsChangedError` unless `questionIds` is exactly the
	 * collection's current questions.
	 */
	reorder(ownerId: string, collectionId: string, questionIds: readonly string[]): Promise<Question[]>;
};

const STORE = "questions";

type Db = NodePgDatabase<typeof schema>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * `"table"."column"`, always. In the select list or RETURNING of a
 * single-table query Drizzle renders `${column}` bare (`"id"`), which inside
 * a correlated subquery binds to the subquery's own table instead.
 */
function qualified(column: AnyPgColumn): SQL {
	return sql`${sql.identifier(getTableName(column.table))}.${sql.identifier(column.name)}`;
}

const hasResponses = sql<boolean>`exists (select 1 from ${responses} where ${qualified(responses.questionId)} = ${qualified(questions.id)})`;

const columns = {
	id: questions.id,
	collectionId: questions.collectionId,
	type: questions.type,
	position: questions.position,
	prompt: questions.prompt,
	content: questions.content,
	hasResponses,
	createdAt: questions.createdAt,
	updatedAt: questions.updatedAt,
};

/** `questions.id = :qid AND questions.collection_id = :cid AND` the collection is the owner's: one condition, never split. */
const questionIn = (ownerId: string, collectionId: string, questionId: string) =>
	and(
		eq(questions.id, questionId),
		eq(questions.collectionId, collectionId),
		ownedCollection(ownerId, questions.collectionId),
	);

/** Every question of collection :cid, if it is the owner's. */
const questionsOf = (ownerId: string, collectionId: string) =>
	and(eq(questions.collectionId, collectionId), ownedCollection(ownerId, questions.collectionId));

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
	refusal: (error: unknown) => QuestionStoreError | undefined = () => undefined,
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
		throw refusal(error) ?? queryFailure(STORE, operation, error);
	}
}

const collectionNotFound = (): never => {
	throw new CollectionNotFoundError();
};

export function createQuestionStore(db: Db): QuestionStore {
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
					return rows.map(toQuestion);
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
						// Positions are contiguous from 0, so the count is the next one. The
						// lock above means no other write to this collection runs meanwhile.
						const [{ count }] = await tx
							.select({ count: sql<number>`count(*)::int` })
							.from(questions)
							.where(eq(questions.collectionId, collectionId));
						if (count >= MAX_QUESTIONS_PER_COLLECTION) {
							throw new QuestionLimitError();
						}
						const content = toStoredContent(input, undefined);
						const inserted = await tx.execute<{ id: string }>(sql`
							insert into ${questions} (collection_id, type, position, prompt, content)
							select ${collectionId}::uuid, ${input.type}::text, ${count}::int, ${input.prompt}::text, ${JSON.stringify(content)}::jsonb
							where ${ownedCollection(ownerId, collectionId)}
							returning id`);
						const [{ id }] = inserted.rows;
						const row = await selectOne(tx, ownerId, collectionId, id);
						// Parsed inside the transaction: content that would not read back is never committed.
						return toQuestion(row);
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
					return row && toQuestion(row);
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
						// FOR UPDATE conflicts with the KEY SHARE lock that inserting a
						// response or opening the question in a session takes on this row
						// through their foreign keys. So: a writer already in flight makes
						// this wait until it commits, and one arriving later waits for us.
						const [locked] = await tx
							.select(columns)
							.from(questions)
							.where(questionIn(ownerId, collectionId, questionId))
							.for("update");
						if (!locked) {
							throw new RollbackNotFound();
						}
						const previous = toQuestion(locked);
						if (previous.type !== input.type) {
							throw new QuestionTypeChangeError();
						}
						// A separate statement after the lock, so under READ COMMITTED it
						// sees anything committed while we waited for the lock.
						const state = await tx.execute<{ has_responses: boolean; is_open: boolean }>(sql`
							select
								exists (select 1 from ${responses} where ${responses.questionId} = ${questionId}) as has_responses,
								exists (select 1 from ${sessions} where ${sessions.currentQuestionId} = ${questionId}) as is_open`);
						const [{ has_responses: answered, is_open: open }] = state.rows;
						if (answered) {
							throw new QuestionHasResponsesError();
						}
						if (open) {
							throw new QuestionOpenInSessionError();
						}
						const [updated] = await tx
							.update(questions)
							.set({
								prompt: input.prompt,
								content: toStoredContent(input, previous),
								updatedAt: touchUpdatedAt(questions),
							})
							.where(questionIn(ownerId, collectionId, questionId))
							.returning({ ...columns, hasResponses: sql<boolean>`false` });
						return toQuestion(updated);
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
						// Refused by the NO ACTION foreign keys, not by a prior check: the
						// delete locks the row, so nothing can start referencing it meanwhile.
						const [deleted] = await tx
							.delete(questions)
							.where(questionIn(ownerId, collectionId, questionId))
							.returning({ position: questions.position });
						if (!deleted) {
							throw new RollbackNotFound();
						}
						await tx
							.update(questions)
							.set({ position: sql`${questions.position} - 1`, updatedAt: touchUpdatedAt(questions) })
							.where(and(questionsOf(ownerId, collectionId), gt(questions.position, deleted.position)));
						return true;
					}),
				() => false,
				deleteConflict,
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
						const current = await tx.select({ id: questions.id }).from(questions).where(questionsOf(ownerId, collectionId));
						const wanted = questionIds.map((id) => id.toLowerCase());
						const known = new Set(current.map(({ id }) => id));
						if (
							wanted.length !== known.size ||
							new Set(wanted).size !== wanted.length ||
							!wanted.every((id) => known.has(id))
						) {
							throw new QuestionsChangedError();
						}
						if (wanted.length > 0) {
							const ids = sql.join(
								wanted.map((id) => sql`${id}`),
								sql`, `,
							);
							// Only rows whose place changes are written, so only they get a new updated_at.
							await tx.execute(sql`
								update ${questions}
								set position = o.ord - 1, updated_at = ${touchUpdatedAt(questions)}
								from unnest(array[${ids}]::uuid[]) with ordinality as o(id, ord)
								where ${questions.id} = o.id
									and ${questionsOf(ownerId, collectionId)}
									and ${questions.position} <> o.ord - 1`);
						}
						return (await selectAll(tx, ownerId, collectionId)).map(toQuestion);
					}),
				collectionNotFound,
			);
		},
	};
}

/** The refusal a failed delete stands for, decided by which foreign key refused it. */
function deleteConflict(error: unknown): QuestionStoreError | undefined {
	const { code, constraint } = driverError(error);
	if (code !== FOREIGN_KEY_VIOLATION) {
		return undefined;
	}
	if (constraint === RESPONSES_QUESTION_FK) {
		return new QuestionHasResponsesError();
	}
	if (constraint === SESSIONS_CURRENT_QUESTION_FK) {
		return new QuestionOpenInSessionError();
	}
	// Any other foreign key refusing a question delete is a bug: a logged 500.
	return undefined;
}
