import { and, desc, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Collection } from "@engageed/shared";
import * as schema from "../db/schema";
import { collections } from "../db/schema";
import { driverError, FOREIGN_KEY_VIOLATION, INVALID_TEXT_REPRESENTATION, queryFailure } from "./pg-errors";

/**
 * There is no pagination yet, so the list is capped defensively: an
 * instructor with more collections than this sees the most recently updated
 * ones only. Add pagination before anyone gets near it.
 */
export const COLLECTION_LIST_LIMIT = 500;

/** A session (live, ended or draft) still references the collection, so it cannot be deleted. */
export class CollectionInUseError extends Error {
	constructor() {
		super("collection has sessions");
		this.name = "CollectionInUseError";
	}
}

/**
 * Every method takes the owner's id first and only ever sees that owner's
 * collections: one that belongs to someone else behaves exactly as one that
 * does not exist. There is deliberately no method that ignores the owner.
 * `title` is already validated and trimmed by `collectionTitleSchema`.
 */
export type CollectionStore = {
	/** The owner's collections, most recently updated first, at most `COLLECTION_LIST_LIMIT`. */
	list(ownerId: string): Promise<Collection[]>;
	create(ownerId: string, input: { title: string }): Promise<Collection>;
	/** Undefined if there is no such collection of this owner (or `id` is not a UUID). */
	get(ownerId: string, id: string): Promise<Collection | undefined>;
	/**
	 * Sets the title and moves `updatedAt` strictly forward, by at least a
	 * millisecond so that the change shows in the ISO string. Undefined if
	 * there is no such collection of this owner.
	 */
	rename(ownerId: string, id: string, input: { title: string }): Promise<Collection | undefined>;
	/**
	 * Deletes the collection and, by cascade, its questions. False if there is
	 * no such collection of this owner. Throws `CollectionInUseError` when a
	 * session references it, as decided by the foreign key.
	 */
	delete(ownerId: string, id: string): Promise<boolean>;
	/**
	 * Whether `collectionId` is a collection of `ownerId`. For the routes of
	 * later features (questions, sessions) that act inside a collection; they
	 * answer the same 404 as here when it is false.
	 */
	ownsCollection(ownerId: string, collectionId: string): Promise<boolean>;
};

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

function requireOwner(ownerId: string): void {
	// The type makes the argument required; this stops an empty value too.
	if (typeof ownerId !== "string" || ownerId === "") {
		throw new Error("collections: an owner id is required");
	}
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
					.limit(COLLECTION_LIST_LIMIT);
				return rows.map(toCollection);
			} catch (error) {
				if (isMalformedId(error)) {
					return [];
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
					.set({
						title,
						// Set by the database, not Drizzle's $onUpdate (the app clock): a
						// rename within the same millisecond as the last write still moves
						// it forward visibly.
						updatedAt: sql`greatest(now(), ${collections.updatedAt} + interval '1 millisecond')`,
					})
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
				const deleted = await db
					.delete(collections)
					.where(ownedBy(ownerId, id))
					.returning({ id: collections.id });
				return deleted.length > 0;
			} catch (error) {
				if (isMalformedId(error)) {
					return false;
				}
				// sessions reference collections with NO ACTION; the constraint decides, not a prior check.
				if (driverError(error).code === FOREIGN_KEY_VIOLATION) {
					throw new CollectionInUseError();
				}
				throw queryFailure(STORE, "delete", error);
			}
		},

		async ownsCollection(ownerId, collectionId) {
			requireOwner(ownerId);
			try {
				const [found] = await db
					.select({ id: collections.id })
					.from(collections)
					.where(ownedBy(ownerId, collectionId))
					.limit(1);
				return found !== undefined;
			} catch (error) {
				if (isMalformedId(error)) {
					return false;
				}
				throw queryFailure(STORE, "ownership check", error);
			}
		},
	};
}
