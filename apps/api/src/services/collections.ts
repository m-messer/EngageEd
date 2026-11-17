import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Collection } from "@engageed/shared";
import * as schema from "../db/schema";
import {
	collections,
	RESPONSES_QUESTION_FK,
	SESSIONS_COLLECTION_FK,
	SESSIONS_CURRENT_QUESTION_FK,
	sessions,
} from "../db/schema";
import { touchUpdatedAt } from "../db/timestamps";
import { driverError, FOREIGN_KEY_VIOLATION, INVALID_TEXT_REPRESENTATION, queryFailure } from "./pg-errors";

/**
 * There is no pagination yet, so the list is capped defensively: an
 * instructor with more collections than this gets the most recently updated
 * ones and `hasMore: true`. Add pagination before anyone gets near it.
 */
export const COLLECTION_LIST_LIMIT = 500;

/**
 * The foreign keys that can refuse deleting a collection, all of which mean
 * it has a session that has not ended (ended ones are deleted first): the
 * session's own key on the collection, and the keys on the questions the
 * delete cascades to, which only a session's open question or its responses
 * hold. Postgres reports whichever it checks first. Any
 * other foreign key violation is a bug, not "has sessions", and stays a 500.
 */
export const COLLECTION_IN_USE_FKS: ReadonlySet<string> = new Set([
	SESSIONS_COLLECTION_FK,
	SESSIONS_CURRENT_QUESTION_FK,
	RESPONSES_QUESTION_FK,
]);

/** A session that has not ended (live, or a draft) references the collection, so it cannot be deleted. */
export class CollectionInUseError extends Error {
	constructor() {
		super("collection has sessions");
		this.name = "CollectionInUseError";
	}
}

/** The collection does not exist or is another owner's; the route answers 404 either way. */
export class CollectionNotFoundError extends Error {
	constructor() {
		super("collection not found");
		this.name = "CollectionNotFoundError";
	}
}

export type CollectionList = { collections: Collection[]; hasMore: boolean };

/**
 * Every method takes the owner's id first and only ever sees that owner's
 * collections: one that belongs to someone else behaves exactly as one that
 * does not exist. There is deliberately no method that ignores the owner.
 * `title` is already validated and trimmed by `collectionTitleSchema`.
 */
export type CollectionStore = {
	/**
	 * The owner's collections, most recently updated first, at most
	 * `COLLECTION_LIST_LIMIT`; `hasMore` is true when there were more.
	 */
	list(ownerId: string): Promise<CollectionList>;
	create(ownerId: string, input: { title: string }): Promise<Collection>;
	/** Undefined if there is no such collection of this owner (or `id` is not a UUID). */
	get(ownerId: string, id: string): Promise<Collection | undefined>;
	/**
	 * Sets the title and moves `updatedAt` strictly forward (`touchUpdatedAt`).
	 * Undefined if there is no such collection of this owner.
	 */
	rename(ownerId: string, id: string, input: { title: string }): Promise<Collection | undefined>;
	/**
	 * Deletes the collection, its ended sessions (with their participants and
	 * responses) and, by cascade, its questions, all or nothing. False if there
	 * is no such collection of this owner. Throws `CollectionInUseError` when a
	 * session that has not ended references it, as decided by the foreign keys.
	 */
	delete(ownerId: string, id: string): Promise<boolean>;
	/**
	 * Throws `CollectionNotFoundError` unless `collectionId` is a collection of
	 * `ownerId`. Its only use is to turn a read that would otherwise come back
	 * empty into the 404 (listing the questions of a collection: "none" and
	 * "not yours" must differ). It is never the guard on a write: checking
	 * here and then writing by a child's id lets a caller pair their own
	 * collection with someone else's child row. Writes put
	 * `ownedCollection(...)` in their own statement instead.
	 */
	assertCollectionFound(ownerId: string, collectionId: string): Promise<void>;
};

function requireOwner(ownerId: string): void {
	// The type makes the argument required; this stops an empty value too.
	if (typeof ownerId !== "string" || ownerId === "") {
		throw new Error("collections: an owner id is required");
	}
}

/**
 * A condition, true only when `collectionId` is a collection of `ownerId`,
 * for other stores to put in their own statements so that the ownership
 * check and the write are one statement with nothing in between.
 * `collectionId` is a value (the id from the URL) or a column of the table
 * being written.
 *
 * For a child table, tie the row to the URL's collection AND check that
 * collection's owner, through the row's own column:
 *
 *   // Update: a question of collection :cid, which must be the caller's.
 *   db.update(questions).set({ prompt, updatedAt: touchUpdatedAt(questions) }).where(and(
 *     eq(questions.id, questionId),
 *     eq(questions.collectionId, collectionId),
 *     ownedCollection(ownerId, questions.collectionId),
 *   ))
 *
 *   // Insert: only into a collection of the caller's (0 rows = 404).
 *   db.execute(sql`insert into questions (collection_id, type, position, prompt, content)
 *     select ${collectionId}::uuid, ${type}, ${position}, ${prompt}, ${content}
 *     where ${ownedCollection(ownerId, collectionId)} returning id`)
 *
 * Checking `ownedCollection(ownerId, :cid)` without `questions.collection_id
 * = :cid` (or the column form) would let instructor A change B's question by
 * pairing A's collection id with B's question id. A malformed id string makes
 * Postgres raise 22P02; treat that as not found.
 */
export function ownedCollection(ownerId: string, collectionId: string | AnyPgColumn): SQL {
	requireOwner(ownerId);
	return sql`exists (select 1 from ${collections} where ${collections.id} = ${collectionId} and ${collections.ownerId} = ${ownerId})`;
}

const STORE = "collections";

const columns = {
	id: collections.id,
	title: collections.title,
	createdAt: collections.createdAt,
	updatedAt: collections.updatedAt,
};

type Row = { id: string; title: string; createdAt: Date; updatedAt: Date };

function toCollection(row: Row): Collection {
	return {
		id: row.id,
		title: row.title,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	};
}

/** Postgres rejects a malformed UUID with 22P02: that is "no such collection", never a 500. */
function isMalformedId(error: unknown): boolean {
	return driverError(error).code === INVALID_TEXT_REPRESENTATION;
}

const ownedBy = (ownerId: string, id: string) => and(eq(collections.id, id), eq(collections.ownerId, ownerId));

export function createCollectionStore(db: NodePgDatabase<typeof schema>): CollectionStore {
	return {
		async list(ownerId) {
			requireOwner(ownerId);
			try {
				const rows = await db
					.select(columns)
					.from(collections)
					.where(eq(collections.ownerId, ownerId))
					// Ties on updated_at fall back to newest first, then the id, so the order never wobbles.
					.orderBy(desc(collections.updatedAt), desc(collections.createdAt), desc(collections.id))
					// One more than is returned, to tell whether any were left out.
					.limit(COLLECTION_LIST_LIMIT + 1);
				return {
					collections: rows.slice(0, COLLECTION_LIST_LIMIT).map(toCollection),
					hasMore: rows.length > COLLECTION_LIST_LIMIT,
				};
			} catch (error) {
				if (isMalformedId(error)) {
					return { collections: [], hasMore: false };
				}
				throw queryFailure(STORE, "list", error);
			}
		},

		async create(ownerId, { title }) {
			requireOwner(ownerId);
			try {
				const [created] = await db.insert(collections).values({ ownerId, title }).returning(columns);
				return toCollection(created);
			} catch (error) {
				throw queryFailure(STORE, "insert", error);
			}
		},

		async get(ownerId, id) {
			requireOwner(ownerId);
			try {
				const [found] = await db.select(columns).from(collections).where(ownedBy(ownerId, id)).limit(1);
				return found && toCollection(found);
			} catch (error) {
				if (isMalformedId(error)) {
					return undefined;
				}
				throw queryFailure(STORE, "lookup", error);
			}
		},

		async rename(ownerId, id, { title }) {
			requireOwner(ownerId);
			try {
				const [updated] = await db
					.update(collections)
					.set({ title, updatedAt: touchUpdatedAt(collections) })
					.where(ownedBy(ownerId, id))
					.returning(columns);
				return updated && toCollection(updated);
			} catch (error) {
				if (isMalformedId(error)) {
					return undefined;
				}
				throw queryFailure(STORE, "update", error);
			}
		},

		async delete(ownerId, id) {
			requireOwner(ownerId);
			try {
				// One transaction: the ended sessions go first (their participants and
				// responses by cascade), then the collection. A session that has not
				// ended is left alone, so the collection's delete fails on its foreign
				// key and the transaction rolls the ended sessions back. A start that
				// commits before that foreign key check is seen by it (409); one that
				// waits on the collection row afterwards fails on its own foreign key.
				// So the database decides, and a live session is never deleted.
				const deleted = await db.transaction(async (tx) => {
					await tx
						.delete(sessions)
						.where(
							and(
								eq(sessions.collectionId, id),
								eq(sessions.status, "ended"),
								ownedCollection(ownerId, sessions.collectionId),
							),
						);
					return tx.delete(collections).where(ownedBy(ownerId, id)).returning({ id: collections.id });
				});
				return deleted.length > 0;
			} catch (error) {
				if (isMalformedId(error)) {
					return false;
				}
				// Decided by the constraint, not a prior check; see COLLECTION_IN_USE_FKS.
				const { code, constraint } = driverError(error);
				if (code === FOREIGN_KEY_VIOLATION && typeof constraint === "string" && COLLECTION_IN_USE_FKS.has(constraint)) {
					throw new CollectionInUseError();
				}
				throw queryFailure(STORE, "delete", error);
			}
		},

		async assertCollectionFound(ownerId, collectionId) {
			requireOwner(ownerId);
			let found: { id: string } | undefined;
			try {
				[found] = await db
					.select({ id: collections.id })
					.from(collections)
					.where(ownedBy(ownerId, collectionId))
					.limit(1);
			} catch (error) {
				if (!isMalformedId(error)) {
					throw queryFailure(STORE, "lookup", error);
				}
			}
			if (!found) {
				throw new CollectionNotFoundError();
			}
		},
	};
}
