import { z } from "zod";

/** Matches the length check on `collections.title`. */
export const COLLECTION_TITLE_MAX_LENGTH = 200;

/** Control characters and the Unicode line and paragraph separators; see `displayNameSchema`. */
const CONTROL_CHARACTERS = /[\p{Cc}\u2028\u2029]/u;

export const collectionTitleSchema = z
	.string({ error: "You must enter a title." })
	.trim()
	.min(1, "You must enter a title.")
	.max(COLLECTION_TITLE_MAX_LENGTH, `The title must be at most ${COLLECTION_TITLE_MAX_LENGTH} characters long.`)
	.refine((title) => !CONTROL_CHARACTERS.test(title), "The title cannot contain line breaks or control characters.");

/** A collection of questions as its owner sees it. Timestamps are ISO 8601 strings. */
export const collectionSchema = z.object({
	id: z.uuid(),
	title: z.string(),
	createdAt: z.iso.datetime(),
	updatedAt: z.iso.datetime(),
});

export type Collection = z.infer<typeof collectionSchema>;

/** `POST /api/collections` request body. */
export const createCollectionRequestSchema = z.object({
	title: collectionTitleSchema,
});

export type CreateCollectionRequest = z.infer<typeof createCollectionRequestSchema>;

/** `PATCH /api/collections/:id` request body. */
export const updateCollectionRequestSchema = z.object({
	title: collectionTitleSchema,
});

export type UpdateCollectionRequest = z.infer<typeof updateCollectionRequestSchema>;

/**
 * The 201 body of `POST /api/collections` and the 200 body of
 * `GET /api/collections/:id` and `PATCH /api/collections/:id`.
 */
export const collectionResponseSchema = z.object({
	collection: collectionSchema,
});

export type CollectionResponse = z.infer<typeof collectionResponseSchema>;

/** The 200 body of `GET /api/collections`: the instructor's own, most recently updated first. */
export const collectionListResponseSchema = z.object({
	collections: z.array(collectionSchema),
});

export type CollectionListResponse = z.infer<typeof collectionListResponseSchema>;
