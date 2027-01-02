import {
	collectionListResponseSchema,
	collectionResponseSchema,
	sessionResponseSchema,
} from "@engageed/shared";
import { type APIRequestContext, expect, test } from "@playwright/test";
import { ALICE } from "../env.js";
import { TEMPLATE, type TemplateCollection } from "./template.js";

/**
 * Puts the template's collections into the signed-in instructor's account.
 * A collection whose title is already there is left alone, unless
 * `SEED_REPLACE=1`, when it is deleted (its live session ended first) and
 * made again, so edits to the template reach the stack.
 */

const REPLACE = process.env.SEED_REPLACE === "1";

test.use({ storageState: ALICE.storageState });

async function existingIds(request: APIRequestContext, title: string): Promise<string[]> {
	const response = await request.get("/api/collections");
	expect(response.status(), await response.text()).toBe(200);
	const { collections, hasMore } = collectionListResponseSchema.parse(await response.json());
	const matching = collections.filter((collection) => collection.title === title).map((collection) => collection.id);
	if (matching.length === 0 && hasMore) {
		console.warn(`"${title}" is not among the collections listed, but there are more: it may be made twice.`);
	}
	return matching;
}

/** Deletes a collection, ending its live session first, since one with a live session cannot be deleted. */
async function deleteCollection(request: APIRequestContext, id: string): Promise<void> {
	const first = await request.delete(`/api/collections/${id}`, { data: {} });
	if (first.status() !== 409) {
		expect(first.status(), await first.text()).toBe(204);
		return;
	}
	// Starting a session of a collection that has a live one answers 200 with it, which is how its id is found.
	const live = await request.post(`/api/collections/${id}/sessions`, { data: {} });
	if (live.status() === 200) {
		const { session } = sessionResponseSchema.parse(await live.json());
		await request.post(`/api/sessions/${session.id}/end`, { data: {} });
	}
	const second = await request.delete(`/api/collections/${id}`, { data: {} });
	expect(second.status(), await second.text()).toBe(204);
}

async function create(request: APIRequestContext, template: TemplateCollection): Promise<void> {
	const created = await request.post("/api/collections", { data: { title: template.title } });
	expect(created.status(), await created.text()).toBe(201);
	const { collection } = collectionResponseSchema.parse(await created.json());
	for (const [index, question] of template.questions.entries()) {
		const response = await request.post(`/api/collections/${collection.id}/questions`, { data: question });
		expect(response.status(), `question ${index + 1}: ${await response.text()}`).toBe(201);
	}
}

// One at a time, so two runs of the list never race to make the same title.
test.describe.configure({ mode: "serial" });

for (const template of TEMPLATE) {
	test(template.title, async ({ request }) => {
		const ids = await existingIds(request, template.title);
		if (ids.length > 0 && !REPLACE) {
			test.info().annotations.push({ type: "skipped", description: "already there; SEED_REPLACE=1 makes it again" });
			return;
		}
		for (const id of ids) {
			await deleteCollection(request, id);
		}
		await create(request, template);
	});
}
