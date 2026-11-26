import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { QuestionInput } from "@engageed/shared";
import { createCollectionStore, CollectionNotFoundError } from "../../../src/services/collections";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import {
	createQuestionStore,
	QuestionsChangedError,
	QuestionTypeChangeError,
	StoredQuestionInvalidError,
	toQuestion,
	type QuestionStore,
} from "../../../src/services/questions";
import { createUserStore } from "../../../src/services/users";
import { mcqInput } from "../../support/questions";
import {
	closedPort,
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../support/services";

const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));


describe("toQuestion", () => {
	const row = {
		id: randomUUID(),
		collectionId: randomUUID(),
		type: "mcq",
		position: 0,
		prompt: "Q",
		explanation: "Because.",
		revealOnClose: true,
		hasResponses: false,
		inUse: false,
		createdAt: new Date("2026-11-17T09:00:00.000Z"),
		updatedAt: new Date("2026-11-17T09:00:00.000Z"),
	};

	it("returns the shared shape with ISO timestamps, dropping unknown content keys", () => {
		const options = [
			{ id: randomUUID(), text: "A", correct: true, extra: "x" },
			{ id: randomUUID(), text: "B", correct: false },
		];
		const question = toQuestion({ ...row, content: { options, more: 1 } });
		expect(question.createdAt).toBe("2026-11-17T09:00:00.000Z");
		expect(question).toMatchObject({ explanation: "Because.", revealOnClose: true });
		expect(question.content).toEqual({ allowMultiple: false, options: options.map(({ id, text, correct }) => ({ id, text, correct })) });
	});

	it("throws StoredQuestionInvalidError naming paths but not values", () => {
		const attempt = () => toQuestion({ ...row, content: { options: [{ id: "x", text: "TOP-SECRET", correct: "yes" }] } });
		expect(attempt).toThrow(StoredQuestionInvalidError);
		expect(attempt).toThrow(row.id);
		expect(attempt).not.toThrow(/TOP-SECRET/);
		expect(() => toQuestion({ ...row, type: "hologram", content: {} })).toThrow(StoredQuestionInvalidError);
	});
});

describe("createQuestionStore without an owner", () => {
	it("refuses an empty owner id before touching the database", async () => {
		const store = createQuestionStore({} as never);
		await expect(store.list("", randomUUID())).rejects.toThrow(/owner id is required/);
		await expect(store.create("", randomUUID(), mcqInput())).rejects.toThrow(/owner id is required/);
		await expect(store.reorder("", randomUUID(), [])).rejects.toThrow(/owner id is required/);
	});
});

describe("createQuestionStore when Postgres is unreachable", () => {
	it("throws DependencyUnavailableError from every method, without the parameters", async () => {
		const postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
		const store = createQuestionStore(postgres.db);
		const [owner, collection, question] = [randomUUID(), randomUUID(), randomUUID()];
		const input = mcqInput("Secret prompt");
		try {
			for (const attempt of [
				() => store.list(owner, collection),
				() => store.create(owner, collection, input),
				() => store.get(owner, collection, question),
				() => store.update(owner, collection, question, input),
				() => store.delete(owner, collection, question),
				() => store.reorder(owner, collection, [question]),
			]) {
				const error = await attempt().catch((failure: unknown) => failure);
				expect(error).toBeInstanceOf(DependencyUnavailableError);
				expect(String((error as Error).cause)).not.toContain("Secret prompt");
			}
		} finally {
			await postgres.close();
		}
	});
});

describe.runIf(servicesRequired && !reachable)("createQuestionStore (database required)", () => {
	it("can reach the test database", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but no usable Postgres answered");
	});
});

describe.skipIf(!reachable)("createQuestionStore against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let store: QuestionStore;
	let owner: string;
	let collectionId: string;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		store = createQuestionStore(postgres.db);
		const user = await createUserStore(postgres.db).upsertFromIdentity({
			issuer: "https://idp.example.test/realms/engageed",
			subject: `owner-${randomUUID()}`,
			email: `owner-${randomUUID()}@example.org`,
			displayName: "Owner",
		});
		owner = user.id;
		collectionId = (await createCollectionStore(postgres.db).create(owner, { title: "C" })).id;
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	it("refuses a change of type, changing nothing", async () => {
		const question = await store.create(owner, collectionId, mcqInput());
		const other = { type: "hologram", prompt: "Q", content: {} } as unknown as QuestionInput;

		await expect(store.update(owner, collectionId, question.id, other)).rejects.toThrow(QuestionTypeChangeError);
		expect(await store.get(owner, collectionId, question.id)).toEqual(question);
	});

	it("treats malformed ids as not found", async () => {
		expect(await store.get(owner, "nope", "nope")).toBeUndefined();
		expect(await store.update(owner, collectionId, "nope", mcqInput())).toBeUndefined();
		expect(await store.delete(owner, "nope", randomUUID())).toBe(false);
		await expect(store.list(owner, "nope")).rejects.toThrow(CollectionNotFoundError);
		await expect(store.create(owner, "nope", mcqInput())).rejects.toThrow(CollectionNotFoundError);
		await expect(store.reorder(owner, "nope", [])).rejects.toThrow(CollectionNotFoundError);
	});

	it("refuses a reorder of the right length with an unknown id", async () => {
		const ids = (await store.list(owner, collectionId)).map(({ id }) => id);
		await expect(store.reorder(owner, collectionId, [...ids.slice(1), randomUUID()])).rejects.toThrow(QuestionsChangedError);
	});
});
