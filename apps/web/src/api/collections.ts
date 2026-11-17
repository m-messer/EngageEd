/**
 * api/collections.ts
 *
 * The instructor's question collections. Every call needs a signed-in
 * instructor (the session cookie); a 401 is handled by the interceptor the
 * router guard installs. Responses are parsed with the shared schemas, so a
 * body that is not the contract's shape rejects instead of reaching a page.
 */

import {
	type Collection,
	type CollectionListResponse,
	collectionListResponseSchema,
	collectionResponseSchema,
	type CreateCollectionRequest,
	type UpdateCollectionRequest,
} from "@engageed/shared";
import axios from "axios";
import { JSON_READ, JSON_REQUEST } from "./client";

export const COLLECTIONS_ENDPOINT = "/api/collections";

/** The URL of one collection. */
export function collectionUrl(id: string): string {
	return `${COLLECTIONS_ENDPOINT}/${encodeURIComponent(id)}`;
}

/**
 * `GET /api/collections`: the instructor's own, most recently updated first.
 * The API caps the list; `hasMore` is true when older collections were left out.
 */
export async function listCollections(): Promise<CollectionListResponse> {
	const response = await axios.get(COLLECTIONS_ENDPOINT, JSON_READ);
	return collectionListResponseSchema.parse(response.data);
}

/** `POST /api/collections`. */
export async function createCollection(body: CreateCollectionRequest): Promise<Collection> {
	const response = await axios.post(COLLECTIONS_ENDPOINT, body, JSON_REQUEST);
	return collectionResponseSchema.parse(response.data).collection;
}

/** `GET /api/collections/:id`. Rejects with a 404 for a collection that does not exist or is not the instructor's. */
export async function getCollection(id: string): Promise<Collection> {
	const response = await axios.get(collectionUrl(id), JSON_READ);
	return collectionResponseSchema.parse(response.data).collection;
}

/** `PATCH /api/collections/:id`. */
export async function updateCollection(id: string, body: UpdateCollectionRequest): Promise<Collection> {
	const response = await axios.patch(collectionUrl(id), body, JSON_REQUEST);
	return collectionResponseSchema.parse(response.data).collection;
}

/**
 * `DELETE /api/collections/:id`. Sends an empty JSON body so the request
 * carries `Content-Type: application/json`, which the API requires.
 * Its ended sessions and their responses are deleted with it. Rejects with a
 * 409 when it has a live session.
 */
export async function deleteCollection(id: string): Promise<void> {
	await axios.delete(collectionUrl(id), { ...JSON_REQUEST, data: {} });
}

/** Most recently updated first, as the list endpoint returns them. */
export function sortByUpdated(collections: readonly Collection[]): Collection[] {
	return [...collections].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}
