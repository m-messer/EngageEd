import { randomUUID } from "node:crypto";
import { collectionResponseSchema, questionResponseSchema } from "@engageed/shared";
import type { APIResponse, Page, TestInfo } from "@playwright/test";
import { expect, expectAccessible, mcq, type SignedIn, test, uniqueTitle } from "../fixtures.js";

/** Status and body of a response, for comparing two 404s byte for byte. */
async function snapshot(response: APIResponse) {
	return { status: response.status(), contentType: response.headers()["content-type"], body: await response.text() };
}

/** Everything the page says once its h1 shows `heading`. */
async function pageText(page: Page, path: string, heading: string): Promise<string> {
	await page.goto(path);
	await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
	await expect(page.getByRole("status")).toHaveCount(0);
	return page.getByRole("main").innerText();
}

/** Alice's collection with one question, bob's own empty collection, and ids nobody has. */
async function seed(alice: SignedIn, bob: SignedIn, testInfo: TestInfo) {
	const title = uniqueTitle(testInfo, "Alice only");
	const created = await alice.createCollection(title);
	const question = await alice.createQuestion(created.id, mcq("Alice's private question?", ["Mine", "Not yours"]));
	// Adding the question bumped the collection's updatedAt: take the copy as it is now.
	const reread = await alice.request.get(`/api/collections/${created.id}`);
	const { collection } = collectionResponseSchema.parse(await reread.json());
	const bobsOwn = await bob.createCollection(uniqueTitle(testInfo, "Bob's own"));
	return { title, collection, question, bobsOwn, missing: randomUUID(), missingQuestion: randomUUID() };
}

/** Alice still has her collection and question exactly as she made them. */
async function expectUnchanged(alice: SignedIn, { title, collection, question }: Awaited<ReturnType<typeof seed>>) {
	const storedCollection = await alice.request.get(`/api/collections/${collection.id}`);
	expect(storedCollection.status()).toBe(200);
	expect(collectionResponseSchema.parse(await storedCollection.json()).collection).toEqual(collection);
	const storedQuestion = await alice.request.get(`/api/collections/${collection.id}/questions/${question.id}`);
	expect(storedQuestion.status()).toBe(200);
	expect(questionResponseSchema.parse(await storedQuestion.json()).question).toEqual(question);

	await alice.page.goto(`/collections/${collection.id}`);
	await expect(alice.page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	await expect(alice.page.getByRole("heading", { level: 3, name: "Question 1", exact: true })).toBeVisible();
	await expect(alice.page.getByText("Alice's private question?")).toBeVisible();
}

test("another instructor's collection and question pages look exactly like ones that do not exist", async ({
	alice,
	bob,
}, testInfo) => {
	const seeded = await seed(alice, bob, testInfo);
	const { title, collection, question, bobsOwn, missing, missingQuestion } = seeded;

	// The collection page.
	const theirs = await pageText(bob.page, `/collections/${collection.id}`, "Collection not found.");
	await expect(bob.page.getByText("It may have been deleted, or the link may be wrong.")).toBeVisible();
	await expect(bob.page.getByText(title)).toHaveCount(0);
	await expect(bob.page.getByText("Alice's private question?")).toHaveCount(0);
	await expect(bob.page).toHaveTitle("Collection not found – EngageEd");
	await expectAccessible(bob.page);
	const nobodys = await pageText(bob.page, `/collections/${missing}`, "Collection not found.");
	expect(theirs).toBe(nobodys);

	// The question editor, under alice's collection.
	const theirQuestion = await pageText(
		bob.page,
		`/collections/${collection.id}/questions/${question.id}`,
		"Collection not found.",
	);
	await expect(bob.page.getByLabel("Question", { exact: true })).toHaveCount(0);
	await expect(bob.page.getByText("Alice's private question?")).toHaveCount(0);
	await expectAccessible(bob.page);
	const nobodysQuestion = await pageText(
		bob.page,
		`/collections/${missing}/questions/${missingQuestion}`,
		"Collection not found.",
	);
	expect(theirQuestion).toBe(nobodysQuestion);

	// Alice's question id under bob's own collection.
	const crossed = await pageText(
		bob.page,
		`/collections/${bobsOwn.id}/questions/${question.id}`,
		"Question not found.",
	);
	await expect(bob.page.getByText("Alice's private question?")).toHaveCount(0);
	const crossedMissing = await pageText(
		bob.page,
		`/collections/${bobsOwn.id}/questions/${missingQuestion}`,
		"Question not found.",
	);
	expect(crossed).toBe(crossedMissing);

	await expectUnchanged(alice, seeded);
});

test("another instructor's collection and question answer 404 exactly like ones that do not exist", async ({
	alice,
	bob,
}, testInfo) => {
	const seeded = await seed(alice, bob, testInfo);
	const { collection, question, bobsOwn, missing, missingQuestion } = seeded;

	const pairs: Array<[string, () => Promise<APIResponse>, () => Promise<APIResponse>]> = [
		[
			"GET collection",
			() => bob.request.get(`/api/collections/${collection.id}`),
			() => bob.request.get(`/api/collections/${missing}`),
		],
		[
			"GET question list",
			() => bob.request.get(`/api/collections/${collection.id}/questions`),
			() => bob.request.get(`/api/collections/${missing}/questions`),
		],
		[
			"GET question",
			() => bob.request.get(`/api/collections/${collection.id}/questions/${question.id}`),
			() => bob.request.get(`/api/collections/${missing}/questions/${missingQuestion}`),
		],
		[
			"GET question under bob's collection",
			() => bob.request.get(`/api/collections/${bobsOwn.id}/questions/${question.id}`),
			() => bob.request.get(`/api/collections/${bobsOwn.id}/questions/${missingQuestion}`),
		],
		[
			"PATCH collection",
			() => bob.request.patch(`/api/collections/${collection.id}`, { data: { title: "Taken by Bob" } }),
			() => bob.request.patch(`/api/collections/${missing}`, { data: { title: "Taken by Bob" } }),
		],
		[
			"PUT question",
			() => bob.request.put(`/api/collections/${collection.id}/questions/${question.id}`, { data: mcq("Changed by Bob?") }),
			() => bob.request.put(`/api/collections/${missing}/questions/${missingQuestion}`, { data: mcq("Changed by Bob?") }),
		],
		[
			"DELETE question",
			() => bob.request.delete(`/api/collections/${collection.id}/questions/${question.id}`, { data: {} }),
			() => bob.request.delete(`/api/collections/${missing}/questions/${missingQuestion}`, { data: {} }),
		],
		[
			"DELETE collection",
			() => bob.request.delete(`/api/collections/${collection.id}`, { data: {} }),
			() => bob.request.delete(`/api/collections/${missing}`, { data: {} }),
		],
	];
	for (const [label, forTheirs, forNobodys] of pairs) {
		const [a, b] = [await snapshot(await forTheirs()), await snapshot(await forNobodys())];
		expect(a.status, label).toBe(404);
		expect(a, label).toEqual(b);
		expect(JSON.parse(a.body), label).toEqual({ error: expect.any(String) });
	}

	await expectUnchanged(alice, seeded);
});
