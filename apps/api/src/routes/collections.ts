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
import { CollectionInUseError, type CollectionStore } from "../services/collections";

export const COLLECTION_NOT_FOUND = "Collection not found.";
export const COLLECTION_IN_USE = "This collection has sessions and cannot be deleted.";

/** The textual form Postgres accepts for a uuid, in either letter case. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The one answer for "not yours", "does not exist" and "not even a UUID", so
 * a caller cannot tell them apart.
 */
function notFound(): ApiError {
	return new ApiError(404, COLLECTION_NOT_FOUND);
}

/** The `:id` parameter, or the 404 if it cannot be a collection id. */
function collectionId(params: { id: string }): string {
	if (!UUID_PATTERN.test(params.id)) {
		throw notFound();
	}
	return params.id;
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
			const list = await collections.list(req.instructor.id);
			res.status(200).json({ collections: list } satisfies CollectionListResponse);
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
				if (error instanceof CollectionInUseError) {
					throw new ApiError(409, COLLECTION_IN_USE);
				}
				throw error;
			}
			if (!deleted) {
				throw notFound();
			}
			res.status(204).end();
		}),
	);

	return router;
}
