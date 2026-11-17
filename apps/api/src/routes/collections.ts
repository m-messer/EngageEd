import { Router } from "express";
import {
	createCollectionRequestSchema,
	updateCollectionRequestSchema,
	type CollectionListResponse,
	type CollectionResponse,
} from "@engageed/shared";
import { instructorHandler } from "../middleware/auth";
import { ApiError } from "../middleware/errors";
import { parseBody } from "../middleware/validation";
import { CollectionInUseError, CollectionNotFoundError, type CollectionStore } from "../services/collections";

export const COLLECTION_NOT_FOUND = "Collection not found.";
export const COLLECTION_IN_USE = "End the live session before deleting this collection.";

/** The textual form Postgres accepts for a uuid, in either letter case. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The one answer for "not yours", "does not exist" and "not even a UUID", so
 * a caller cannot tell them apart.
 */
function notFound(): ApiError {
	return new ApiError(404, COLLECTION_NOT_FOUND);
}

/**
 * The collection id from a route parameter, or the 404 if it cannot be one.
 * For the routes of later features nested in a collection too.
 */
export function collectionIdParam(value: string): string {
	if (!UUID_PATTERN.test(value)) {
		throw notFound();
	}
	return value;
}

function collectionId(params: { id: string }): string {
	return collectionIdParam(params.id);
}

/**
 * Maps the collection store's expected failures to responses: not found (or
 * not yours) is the 404, in use is the 409. For later features' routes too.
 */
export function toCollectionApiError(error: unknown): unknown {
	if (error instanceof CollectionNotFoundError) {
		return notFound();
	}
	if (error instanceof CollectionInUseError) {
		return new ApiError(409, COLLECTION_IN_USE);
	}
	return error;
}

export type CollectionsRouterOptions = {
	collections: CollectionStore;
};

/**
 * `/api/collections`: the signed-in instructor's collections. See
 * @engageed/shared's collections.ts. `createApp` puts every route behind the
 * sign-in and the JSON Content-Type check; each passes the instructor's id
 * to the store, which only ever matches rows of that owner.
 */
export function createCollectionsRouter({ collections }: CollectionsRouterOptions): Router {
	const router = Router();

	// Answers are one instructor's data; no shared cache may keep them.
	router.use((_req, res, next) => {
		res.set("Cache-Control", "no-store");
		next();
	});

	router.get(
		"/",
		instructorHandler(async (req, res) => {
			const { collections: list, hasMore } = await collections.list(req.instructor.id);
			res.status(200).json({ collections: list, hasMore } satisfies CollectionListResponse);
		}),
	);

	router.post(
		"/",
		instructorHandler(async (req, res) => {
			const input = parseBody(createCollectionRequestSchema, req);
			const collection = await collections.create(req.instructor.id, input);
			res.status(201).json({ collection } satisfies CollectionResponse);
		}),
	);

	router.get(
		"/:id",
		instructorHandler<{ id: string }>(async (req, res) => {
			const collection = await collections.get(req.instructor.id, collectionId(req.params));
			if (!collection) {
				throw notFound();
			}
			res.status(200).json({ collection } satisfies CollectionResponse);
		}),
	);

	router.patch(
		"/:id",
		instructorHandler<{ id: string }>(async (req, res) => {
			// The id first: an unknown collection is a 404 whatever the body says.
			const id = collectionId(req.params);
			const input = parseBody(updateCollectionRequestSchema, req);
			const collection = await collections.rename(req.instructor.id, id, input);
			if (!collection) {
				throw notFound();
			}
			res.status(200).json({ collection } satisfies CollectionResponse);
		}),
	);

	router.delete(
		"/:id",
		instructorHandler<{ id: string }>(async (req, res) => {
			const id = collectionId(req.params);
			let deleted: boolean;
			try {
				deleted = await collections.delete(req.instructor.id, id);
			} catch (error) {
				throw toCollectionApiError(error);
			}
			if (!deleted) {
				throw notFound();
			}
			res.status(204).end();
		}),
	);

	return router;
}
