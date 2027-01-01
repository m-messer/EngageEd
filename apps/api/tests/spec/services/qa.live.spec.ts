import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { count, eq, sql } from "drizzle-orm";
import { QA_MAX_PER_SESSION } from "@engageed/shared";
import { audienceQuestions, collections, databaseNow, participants, sessions, users } from "@engageed/db";
import type { ParticipantClaims } from "../../../src/services/participant-tokens";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import {
	createQaStore,
	QaClosedError,
	QaQuestionNotFoundError,
	QaSessionFullError,
	type QaStore,
} from "../../../src/services/qa";
import { ParticipantNotFoundError } from "../../../src/services/responses";
import { createMigratedTestDatabase, postgresAnswers, resolveTestDatabaseUrl, servicesRequired } from "../../support/services";

// What the acceptance tests do not show about the audience question store
// (F18): that the open check and the session's cap hold when students ask at
// once, and how it answers for a participant who is gone. The store is called
// directly, as the participant routes do after verifying the token. Creates
// and drops a throwaway database; skipped when Postgres does not answer,
// unless REQUIRE_TEST_SERVICES=1.
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe.skipIf(!reachable && !servicesRequired)("the audience question store, against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let store: QaStore;

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		store = createQaStore(postgres.db);
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	/** A live session with Q&A as `qaEnabled` says, of a new instructor's new collection, and `participantCount` participants. */
	async function liveSession(participantCount: number, qaEnabled = true) {
		const [{ id: ownerId }] = await postgres.db
			.insert(users)
			.values({
				oidcIssuer: "https://idp.example.test",
				oidcSubject: randomUUID(),
				email: `${randomUUID()}@example.org`,
				displayName: "Ada",
			})
			.returning({ id: users.id });
		const [{ id: collectionId }] = await postgres.db
			.insert(collections)
			.values({ ownerId, title: "Questions" })
			.returning({ id: collections.id });
		const [{ id: sessionId }] = await postgres.db
			.insert(sessions)
			.values({
				ownerId,
				collectionId,
				joinCode: randomUUID().split("-").join("").slice(0, 8).toUpperCase(),
				status: "live",
				startedAt: databaseNow(),
				qaEnabled,
			})
			.returning({ id: sessions.id });
		const claims: ParticipantClaims[] = [];
		for (let index = 0; index < participantCount; index++) {
			const [{ id }] = await postgres.db
				.insert(participants)
				.values({ sessionId, displayName: `Student ${index}` })
				.returning({ id: participants.id });
			claims.push({ participantId: id, sessionId });
		}
		return { ownerId, sessionId, claims };
	}

	async function rowCount(sessionId: string): Promise<number> {
		const [row] = await postgres.db.select({ total: count() }).from(audienceQuestions).where(eq(audienceQuestions.sessionId, sessionId));
		return row.total;
	}

	const settle = (asks: Promise<unknown>[]) => Promise.allSettled(asks);

	it("stores no more than QA_MAX_PER_SESSION questions when the last places are asked for at once", async () => {
		const { sessionId, claims } = await liveSession(30);
		const free = 10;
		await postgres.db.insert(audienceQuestions).values(
			Array.from({ length: QA_MAX_PER_SESSION - free }, (_, index) => ({
				sessionId,
				participantId: claims[0].participantId,
				text: `Seeded ${index}`,
			})),
		);

		const outcomes = await settle(claims.map((claim, index) => store.ask(claim, `At once ${index}`)));

		const stored = outcomes.filter((outcome) => outcome.status === "fulfilled");
		const refused = outcomes.filter((outcome) => outcome.status === "rejected");
		expect(stored).toHaveLength(free);
		for (const outcome of refused) {
			expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(QaSessionFullError);
		}
		expect(await rowCount(sessionId)).toBe(QA_MAX_PER_SESSION);
	});

	it("never stores a question after the session's end: each ask racing it is stored or refused as closed", async () => {
		const { ownerId, sessionId, claims } = await liveSession(20);

		const asks = claims.map((claim, index) => store.ask(claim, `Racing ${index}`));
		const ending = postgres.db
			.update(sessions)
			.set({ status: "ended", endedAt: databaseNow() })
			.where(eq(sessions.id, sessionId));
		const [outcomes] = await Promise.all([settle(asks), ending]);

		const stored = outcomes.filter((outcome) => outcome.status === "fulfilled");
		for (const outcome of outcomes.filter((each) => each.status === "rejected")) {
			expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(QaClosedError);
		}
		expect(await rowCount(sessionId)).toBe(stored.length);
		await expect(store.ask(claims[0], "After the end")).rejects.toBeInstanceOf(QaClosedError);
		expect(await store.forSession(ownerId, sessionId)).toHaveLength(stored.length);
	});

	it("times an ask that waited for the session's lock after the question it waited for", async () => {
		const { ownerId, sessionId, claims } = await liveSession(2);
		let waiting: Promise<Awaited<ReturnType<QaStore["ask"]>>> | undefined;

		// Holds the session's lock as another ask would, and stores that ask's
		// question only once the store's ask has begun and is waiting for it.
		await postgres.db.transaction(async (tx) => {
			await tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, sessionId)).for("no key update");
			waiting = store.ask(claims[1], "Waited");
			await sleep(300);
			await tx
				.insert(audienceQuestions)
				.values({ sessionId, participantId: claims[0].participantId, text: "Held the lock", createdAt: sql`clock_timestamp()` });
			await sleep(20);
		});
		const waited = await waiting!;

		const listed = await store.forSession(ownerId, sessionId);
		expect(listed?.map(({ text }) => text)).toEqual(["Held the lock", "Waited"]);
		expect(Date.parse(waited.askedAt)).toBeGreaterThan(Date.parse(listed![0].askedAt));
	});

	it("refuses asking while Q&A is off", async () => {
		const { sessionId, claims } = await liveSession(1, false);

		await expect(store.ask(claims[0], "Is this on?")).rejects.toBeInstanceOf(QaClosedError);
		expect(await rowCount(sessionId)).toBe(0);
	});

	it("says what asking needs to know: whether Q&A is open and the session's limit", async () => {
		const { sessionId, claims } = await liveSession(1, false);
		expect(await store.askingState(claims[0])).toEqual({ open: false, perMinute: 5 });

		await postgres.db.update(sessions).set({ qaEnabled: true, qaPerMinute: 12 }).where(eq(sessions.id, sessionId));
		expect(await store.askingState(claims[0])).toEqual({ open: true, perMinute: 12 });

		await postgres.db.update(sessions).set({ status: "ended", endedAt: databaseNow() }).where(eq(sessions.id, sessionId));
		expect(await store.askingState(claims[0])).toEqual({ open: false, perMinute: 12 });
	});

	it("knows no participant who is gone, or whose token names another session", async () => {
		const { sessionId, claims } = await liveSession(1);
		const other = await liveSession(1);
		const question = await store.ask(claims[0], "Still here?");
		const elsewhere: ParticipantClaims = { participantId: claims[0].participantId, sessionId: other.sessionId };

		expect(await store.askingState(elsewhere)).toBeUndefined();
		expect(await store.own(elsewhere)).toBeUndefined();
		await expect(store.ask(elsewhere, "Here?")).rejects.toBeInstanceOf(ParticipantNotFoundError);
		await expect(store.withdraw(elsewhere, question.id)).rejects.toBeInstanceOf(ParticipantNotFoundError);

		await postgres.db.delete(participants).where(eq(participants.id, claims[0].participantId));
		expect(await store.askingState(claims[0])).toBeUndefined();
		expect(await store.own(claims[0])).toBeUndefined();
		await expect(store.ask(claims[0], "Gone?")).rejects.toBeInstanceOf(ParticipantNotFoundError);
		expect(await rowCount(sessionId)).toBe(0);
	});

	it("withdraws only the participant's own question, and none once the session has ended", async () => {
		const { sessionId, claims } = await liveSession(2);
		const mine = await store.ask(claims[0], "Mine");
		const theirs = await store.ask(claims[1], "Theirs");

		await expect(store.withdraw(claims[0], theirs.id)).rejects.toBeInstanceOf(QaQuestionNotFoundError);
		await store.withdraw(claims[0], mine.id);
		await expect(store.withdraw(claims[0], mine.id)).rejects.toBeInstanceOf(QaQuestionNotFoundError);

		await postgres.db.update(sessions).set({ status: "ended", endedAt: databaseNow() }).where(eq(sessions.id, sessionId));
		await expect(store.withdraw(claims[1], theirs.id)).rejects.toBeInstanceOf(QaClosedError);
		expect(await rowCount(sessionId)).toBe(1);
	});

	it("lists no draft session, as the rest of the session routes know none", async () => {
		const { ownerId, sessionId } = await liveSession(0);
		await postgres.db.update(sessions).set({ status: "draft", startedAt: null }).where(eq(sessions.id, sessionId));

		expect(await store.forSession(ownerId, sessionId)).toBeUndefined();
	});

	it("lists a session only for its owner, and the student's own questions oldest first", async () => {
		const { ownerId, sessionId, claims } = await liveSession(2);
		const first = await store.ask(claims[0], "First");
		const second = await store.ask(claims[1], "Second");
		const third = await store.ask(claims[0], "Third");

		expect(await store.forSession(randomUUID(), sessionId)).toBeUndefined();
		expect(await store.forSession(ownerId, randomUUID())).toBeUndefined();
		expect(await store.forSession(ownerId, sessionId)).toEqual([first, second, third]);
		expect(await store.own(claims[0])).toEqual([first, third].map(({ id, text, askedAt }) => ({ id, text, askedAt })));
	});
});
