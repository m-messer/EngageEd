import axios from "axios";
import { describe, expect, test, vi } from "vitest";
import { errorMessage, errorStatus } from "../../../src/api/client";
import {
	collectionUrl,
	createCollection,
	deleteCollection,
	getCollection,
	listCollections,
	sortByUpdated,
	updateCollection,
} from "../../../src/api/collections";
import { httpError, networkError } from "../../utils";

const mockedAxios = axios as unknown as {
	get: ReturnType<typeof vi.fn>
	post: ReturnType<typeof vi.fn>
	patch: ReturnType<typeof vi.fn>
	delete: ReturnType<typeof vi.fn>
};

const week3 = {
	id: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
	title: "Week 3 quiz",
	createdAt: "2026-11-01T09:00:00.000Z",
	updatedAt: "2026-11-10T09:00:00.000Z",
};

const jsonHeaders = expect.objectContaining({
	headers: expect.objectContaining({ "Content-Type": "application/json" }),
});

describe("collections API client", () => {
	test("listCollections GETs /api/collections and returns the parsed list and hasMore", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { collections: [week3], hasMore: false } });

		await expect(listCollections()).resolves.toEqual({ collections: [week3], hasMore: false });
		expect(mockedAxios.get).toHaveBeenCalledWith("/api/collections", expect.anything());

		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { collections: [week3], hasMore: true } });
		await expect(listCollections()).resolves.toEqual({ collections: [week3], hasMore: true });
	});

	test("listCollections rejects a body that is not the contract's shape", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: "<!doctype html>" });
		await expect(listCollections()).rejects.toBeTruthy();

		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { collections: [{ ...week3, id: "not-a-uuid" }], hasMore: false } });
		await expect(listCollections()).rejects.toBeTruthy();

		// hasMore is part of the contract; a body without it is not accepted.
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { collections: [week3] } });
		await expect(listCollections()).rejects.toBeTruthy();
	});

	test("createCollection POSTs { title } as JSON and returns the collection", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { collection: week3 } });

		await expect(createCollection({ title: "Week 3 quiz" })).resolves.toEqual(week3);
		expect(mockedAxios.post).toHaveBeenCalledWith("/api/collections", { title: "Week 3 quiz" }, jsonHeaders);
	});

	test("getCollection GETs one collection", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { collection: week3 } });

		await expect(getCollection(week3.id)).resolves.toEqual(week3);
		expect(mockedAxios.get).toHaveBeenCalledWith(`/api/collections/${week3.id}`, expect.anything());
	});

	test("updateCollection PATCHes { title } as JSON", async () => {
		const renamed = { ...week3, title: "Week 4 quiz" };
		mockedAxios.patch.mockResolvedValueOnce({ status: 200, data: { collection: renamed } });

		await expect(updateCollection(week3.id, { title: "Week 4 quiz" })).resolves.toEqual(renamed);
		expect(mockedAxios.patch).toHaveBeenCalledWith(`/api/collections/${week3.id}`, { title: "Week 4 quiz" }, jsonHeaders);
	});

	test("deleteCollection sends DELETE with a JSON content type and an empty JSON body", async () => {
		mockedAxios.delete.mockResolvedValueOnce({ status: 204, data: "" });

		await expect(deleteCollection(week3.id)).resolves.toBeUndefined();
		expect(mockedAxios.delete).toHaveBeenCalledWith(
			`/api/collections/${week3.id}`,
			expect.objectContaining({
				data: {},
				headers: expect.objectContaining({ "Content-Type": "application/json" }),
			}),
		);
	});

	test("ids are encoded into the URL", () => {
		expect(collectionUrl("a/b?c")).toBe("/api/collections/a%2Fb%3Fc");
	});

	test("failures reject with the server's status and message", async () => {
		mockedAxios.delete.mockRejectedValueOnce(
			httpError(409, { error: "This collection has sessions and cannot be deleted." }, collectionUrl(week3.id)),
		);
		const conflict = await deleteCollection(week3.id).catch((error: unknown) => error);
		expect(errorStatus(conflict)).toBe(409);
		expect(errorMessage(conflict)).toBe("This collection has sessions and cannot be deleted.");

		mockedAxios.get.mockRejectedValueOnce(httpError(404, { error: "Collection not found." }, collectionUrl(week3.id)));
		const missing = await getCollection(week3.id).catch((error: unknown) => error);
		expect(errorStatus(missing)).toBe(404);
		expect(errorMessage(missing)).toBe("Collection not found.");

		mockedAxios.post.mockRejectedValueOnce(networkError("/api/collections"));
		const offline = await createCollection({ title: "x" }).catch((error: unknown) => error);
		expect(errorMessage(offline)).toBe("Cannot connect to server, please try again later.");
	});

	test("sortByUpdated puts the most recently updated first without mutating its input", () => {
		const older = { ...week3, id: "6fa459ea-ee8a-4ca4-894e-db77e160355e", updatedAt: "2026-10-01T00:00:00.000Z" };
		const input = [older, week3];
		expect(sortByUpdated(input)).toEqual([week3, older]);
		expect(input).toEqual([older, week3]);
	});
});
