import { randomUUID } from "node:crypto";
import type { Express } from "express";
import type { Collection } from "@engageed/shared";
import { createCollectionsRouter } from "../../src/routes/collections";
import {
	COLLECTION_LIST_LIMIT,
	CollectionInUseError,
	CollectionNotFoundError,
	type CollectionStore,
} from "../../src/services/collections";
import { createTestApp, type FakeOidc, signIn as signInWithProvider, type TestAppOptions } from "./auth";

type StoredCollection = { id: string; ownerId: string; title: string; createdAt: number; updatedAt: number };

/**
 * Collections in a Map with the Postgres store's semantics: owner-scoped
 * matching, newest `updatedAt` first, renames that move `updatedAt` forward by
 * at least a millisecond, and a delete refused while `sessionsFor` holds the
 * collection's id (it has a live session; ended sessions are deleted with it).
 * `now` is the test's clock.
 */
export function createMemoryCollectionStore(now: () => number = Date.now) {
	const rows = new Map<string, StoredCollection>();
	const sessionsFor = new Set<string>();
	const out = (row: StoredCollection): Collection => ({
		id: row.id,
		title: row.title,
		createdAt: new Date(row.createdAt).toISOString(),
		updatedAt: new Date(row.updatedAt).toISOString(),
	});
	const owned = (ownerId: string, id: string) => {
		const row = rows.get(id.toLowerCase());
		return row && row.ownerId === ownerId ? row : undefined;
	};
	const store: CollectionStore & {
		/** Every row with its owner, for checking nothing changed. */
		all(): (Collection & { ownerId: string })[];
		/** Marks a collection as having a live session, which refuses its delete. */
		addSession(collectionId: string): void;
		/** Moves a collection's `updatedAt` forward as `touchUpdatedAt` does (a change to its questions). */
		touch(collectionId: string): void;
	} = {
		async list(ownerId) {
			const mine = [...rows.values()]
				.filter((row) => row.ownerId === ownerId)
				.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
			return { collections: mine.slice(0, COLLECTION_LIST_LIMIT).map(out), hasMore: mine.length > COLLECTION_LIST_LIMIT };
		},
		async create(ownerId, { title }) {
			const at = now();
			const row = { id: randomUUID(), ownerId, title, createdAt: at, updatedAt: at };
			rows.set(row.id, row);
			return out(row);
		},
		async get(ownerId, id) {
			const row = owned(ownerId, id);
			return row && out(row);
		},
		async rename(ownerId, id, { title }) {
			const row = owned(ownerId, id);
			if (!row) {
				return undefined;
			}
			row.title = title;
			row.updatedAt = Math.max(now(), row.updatedAt + 1);
			return out(row);
		},
		async delete(ownerId, id) {
			const row = owned(ownerId, id);
			if (!row) {
				return false;
			}
			if (sessionsFor.has(row.id)) {
				throw new CollectionInUseError();
			}
			rows.delete(row.id);
			return true;
		},
		async assertCollectionFound(ownerId, collectionId) {
			if (!owned(ownerId, collectionId)) {
				throw new CollectionNotFoundError();
			}
		},
		all: () => [...rows.values()].map((row) => ({ ...out(row), ownerId: row.ownerId })),
		addSession: (collectionId) => {
			sessionsFor.add(collectionId);
		},
		touch: (collectionId) => {
			const row = rows.get(collectionId.toLowerCase());
			if (row) {
				row.updatedAt = Math.max(now(), row.updatedAt + 1);
			}
		},
	};
	return store;
}

/** A collection store whose every method fails: for apps whose collection routes are never reached. */
export const unusedCollections: CollectionStore = {
	list: () => Promise.reject(new Error("unused")),
	create: () => Promise.reject(new Error("unused")),
	get: () => Promise.reject(new Error("unused")),
	rename: () => Promise.reject(new Error("unused")),
	delete: () => Promise.reject(new Error("unused")),
	assertCollectionFound: () => Promise.reject(new Error("unused")),
};

export type SignedInInstructor = { id: string; cookie: string };

/** Signs a new instructor in through the fake identity provider, returning their id and the cookie to send. */
export async function signIn(app: Express, oidc: FakeOidc, name: string): Promise<SignedInInstructor> {
	const subject = `${name.toLowerCase()}-${randomUUID()}`;
	const { id, cookie } = await signInWithProvider(app, oidc, { subject, email: `${subject}@example.org`, name });
	return { id, cookie };
}

/** The real app with the collections router over the given store (in memory by default). */
export function createCollectionsTestApp(
	options: TestAppOptions & { collections?: CollectionStore; now?: () => number } = {},
) {
	const collections = createMemoryCollectionStore(options.now);
	const store = options.collections ?? collections;
	const test = createTestApp({
		...options,
		routers: [{ path: "/api/collections", router: createCollectionsRouter({ collections: store }) }],
	});
	return { ...test, collections };
}
