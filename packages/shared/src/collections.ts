import { z } from "zod";
import { hasBidiControls, hasControlCharacters, hasVisibleCharacter } from "./text.js";

/** Matches the length check on `collections.title`. */
export const COLLECTION_TITLE_MAX_LENGTH = 200;

export const collectionTitleSchema = z
	.string({ error: "You must enter a title." })
	.trim()
	.min(1, "You must enter a title.")
	.max(COLLECTION_TITLE_MAX_LENGTH, `The title must be at most ${COLLECTION_TITLE_MAX_LENGTH} characters long.`)
	.refine((title) => !hasControlCharacters(title), "The title cannot contain line breaks or control characters.")
	.refine((title) => !hasBidiControls(title), "The title cannot contain text-direction control characters.")
	// Without this, a title of only zero-width characters would show as an empty link.
	.refine(hasVisibleCharacter, "The title must contain at least one visible character.");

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

/**
 * The 200 body of `GET /api/collections`: the instructor's own, most recently
 * updated first. The list is capped; `hasMore` is true when older collections
 * were left out.
 */
export const collectionListResponseSchema = z.object({
	collections: z.array(collectionSchema),
	hasMore: z.boolean(),
});

export type CollectionListResponse = z.infer<typeof collectionListResponseSchema>;
