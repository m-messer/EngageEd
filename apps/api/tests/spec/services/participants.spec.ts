import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { participantSessionResponseSchema } from "@engageed/shared";
import { createServerRegistry } from "@engageed/plugin-sdk/server";
import { shortPlugin } from "@engageed/plugin-sdk/testing";
import { collections, databaseNow, participants, questions, questionVersions, sessionQuestions, sessions, users } from "@engageed/db";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { createParticipantStore } from "../../../src/services/participants";
import { createPostgres, type Postgres } from "../../../src/services/postgres";
import {
	closedPort,
	createMigratedTestDatabase,
	postgresAnswers,
	resolveTestDatabaseUrl,
	servicesRequired,
} from "../../support/services";

// Integration test: creates and drops a throwaway database. The REST
// behaviour, including the race with a session's end, is in
// tests/spec/acceptance/student-join*.spec.ts.
const resolved = resolveTestDatabaseUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url));

describe("createParticipantStore when Postgres is unreachable", () => {
	it("throws DependencyUnavailableError from every method", async () => {
		const postgres = createPostgres(`postgres://u:p@127.0.0.1:${await closedPort()}/db`);
		const store = createParticipantStore(postgres.db);
		const claims = { participantId: randomUUID(), sessionId: randomUUID() };
		try {
			for (const attempt of [
				() => store.join("ABC234", "Sam"),
				() => store.join("ABC234", "Sam", claims),
				() => store.current(claims),
			]) {
				const error = await attempt().catch((failure: unknown) => failure);
				expect(error).toBeInstanceOf(DependencyUnavailableError);
			}
		} finally {
			await postgres.close();
		}
	});
});

describe.skipIf(!reachable && !servicesRequired)("createParticipantStore against a live Postgres", () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;

	/** A session of a new collection titled "Week 6", with the given code and status. */
	async function session(joinCode: string, status: "live" | "ended" = "live") {
		const [{ id: owner }] = await postgres.db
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
			.values({ ownerId: owner, title: "Week 6" })
			.returning({ id: collections.id });
		const [row] = await postgres.db
			.insert(sessions)
			.values({
				ownerId: owner,
				collectionId,
				joinCode,
				status,
				startedAt: databaseNow(),
				endedAt: status === "ended" ? databaseNow() : null,
			})
			.returning({ id: sessions.id, updatedAt: sessions.updatedAt });
		return { id: row.id, updatedAt: row.updatedAt.toISOString() };
	}

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
	});

	afterAll(async () => {
		await postgres?.close();
		await database?.drop();
	});

	beforeEach(async () => {
		// Everything else belongs to an instructor and goes with them.
		await postgres.db.delete(users);
	});

	describe("join", () => {
		it("adds a participant to the live session with that code and answers the contract's body", async () => {
			const store = createParticipantStore(postgres.db);
			const live = await session("ABC234");

			const joined = await store.join("ABC234", "Sam");

			expect(joined?.created).toBe(true);
			expect(participantSessionResponseSchema.parse(joined?.body)).toEqual({
				participant: { id: joined?.body.participant.id, displayName: "Sam" },
				session: {
					sessionId: live.id,
					status: "live",
					currentQuestionId: null,
					questionPhase: null,
					answerRevealed: false,
					resultsShown: false,
					updatedAt: live.updatedAt,
					qa: { open: false, slot: false, perMinute: 5 },
					joinCode: "ABC234",
					collectionTitle: "Week 6",
				},
			});
			expect(await postgres.db.select({ id: participants.id, display_name: participants.displayName }).from(participants)).toEqual([
				{ id: joined?.body.participant.id, display_name: "Sam" },
			]);
		});

		it("answers undefined, adding nobody, for an unknown code or an ended session's", async () => {
			const store = createParticipantStore(postgres.db);
			await session("ENDED2", "ended");

			expect(await store.join("ENDED2", "Sam")).toBeUndefined();
			expect(await store.join("NOPE23", "Sam")).toBeUndefined();
			expect(await postgres.db.select({ id: participants.id }).from(participants)).toEqual([]);
		});

		it("binds the name and code as values, so SQL in them is stored or matched as text", async () => {
			const store = createParticipantStore(postgres.db);
			const live = await session("ABC234");
			const name = "Robert'); drop table participants; --";

			const joined = await store.join("ABC234", name);
			const renamed = await store.join("ABC234", `${name} "again"`, {
				participantId: joined?.body.participant.id ?? "",
				sessionId: live.id,
			});

			expect(renamed?.body.participant.displayName).toBe(`${name} "again"`);
			expect(await store.join("' or '1'='1", name)).toBeUndefined();
			expect(await postgres.db.select({ display_name: participants.displayName }).from(participants)).toEqual([{ display_name: `${name} "again"` }]);
		});

		it("renames the participant the claims name when they are of that session", async () => {
			const store = createParticipantStore(postgres.db);
			const live = await session("ABC234");
			const first = await store.join("ABC234", "Sam");
			const participantId = first?.body.participant.id ?? "";

			const again = await store.join("ABC234", "Samantha", { participantId, sessionId: live.id });

			expect(again?.created).toBe(false);
			expect(again?.body.participant).toEqual({ id: participantId, displayName: "Samantha" });
			expect(await postgres.db.select({ id: participants.id, display_name: participants.displayName }).from(participants)).toEqual([
				{ id: participantId, display_name: "Samantha" },
			]);
		});

		it("adds a new participant when the claims are of another session or a participant that is gone", async () => {
			const store = createParticipantStore(postgres.db);
			const other = await session("OTHER2");
			await session("ABC234");
			const elsewhere = await store.join("OTHER2", "Sam");
			const gone = { participantId: randomUUID(), sessionId: other.id };

			const moved = await store.join("ABC234", "Sam", { participantId: elsewhere?.body.participant.id ?? "", sessionId: other.id });
			const fresh = await store.join("OTHER2", "Kim", gone);

			expect(moved?.created).toBe(true);
			expect(moved?.body.participant.id).not.toBe(elsewhere?.body.participant.id);
			expect(fresh?.created).toBe(true);
			expect(fresh?.body.participant.id).not.toBe(gone.participantId);
		});

		it("does not rename into an ended session", async () => {
			const store = createParticipantStore(postgres.db);
			const live = await session("ABC234");
			const first = await store.join("ABC234", "Sam");
			await postgres.db.update(sessions).set({ status: "ended", endedAt: databaseNow() }).where(eq(sessions.id, live.id));

			const again = await store.join("ABC234", "Samantha", { participantId: first?.body.participant.id ?? "", sessionId: live.id });

			expect(again).toBeUndefined();
			expect(await postgres.db.select({ display_name: participants.displayName }).from(participants)).toEqual([{ display_name: "Sam" }]);
		});
	});

	describe("current", () => {
		it("answers the participant and their session, ended or not", async () => {
			const store = createParticipantStore(postgres.db);
			const live = await session("ABC234");
			const joined = await store.join("ABC234", "Sam");
			const claims = { participantId: joined?.body.participant.id ?? "", sessionId: live.id };
			await postgres.db.update(sessions).set({ status: "ended", endedAt: databaseNow() }).where(eq(sessions.id, live.id));

			const current = await store.current(claims);

			expect(current?.participant).toEqual(joined?.body.participant);
			expect(current?.session).toMatchObject({ sessionId: live.id, status: "ended", collectionTitle: "Week 6" });
		});

		it("answers the phase of the question on screen and whether its answer is revealed (ADR-011)", async () => {
			const store = createParticipantStore(postgres.db);
			const live = await session("ABC234");
			const joined = await store.join("ABC234", "Sam");
			const claims = { participantId: joined?.body.participant.id ?? "", sessionId: live.id };
			const [{ collectionId }] = await postgres.db
				.select({ collectionId: sessions.collectionId })
				.from(sessions)
				.where(eq(sessions.id, live.id));
			const [{ id: questionId }] = await postgres.db
				.insert(questions)
				.values({ collectionId, type: "io.github.m-messer.engageed.mcq", position: 0, prompt: "Q", content: {} })
				.returning({ id: questions.id });

			expect(joined?.body.session).toMatchObject({ currentQuestionId: null, questionPhase: null, answerRevealed: false });
			await postgres.db.update(sessions).set({ currentQuestionId: questionId }).where(eq(sessions.id, live.id));
			expect((await store.current(claims))?.session).toMatchObject({ currentQuestionId: questionId, questionPhase: "open", answerRevealed: false });
			await postgres.db.update(sessions).set({ questionClosed: true }).where(eq(sessions.id, live.id));
			expect((await store.current(claims))?.session).toMatchObject({ questionPhase: "closed", answerRevealed: false });
			await postgres.db.update(sessions).set({ answerRevealed: true }).where(eq(sessions.id, live.id));
			expect((await store.current(claims))?.session).toMatchObject({ questionPhase: "closed", answerRevealed: true });
		});

		it("answers undefined when the participant is gone or is of another session", async () => {
			const store = createParticipantStore(postgres.db);
			const live = await session("ABC234");
			const other = await session("OTHER2");
			const joined = await store.join("ABC234", "Sam");
			const participantId = joined?.body.participant.id ?? "";

			expect(await store.current({ participantId, sessionId: other.id })).toBeUndefined();
			expect(await store.current({ participantId: randomUUID(), sessionId: live.id })).toBeUndefined();
		});
	});

	describe("the Q&A state of a Q&A slot (F18)", () => {
		// A registry whose one plugin collects audience questions.
		const registry = createServerRegistry([{ ...shortPlugin, shared: { ...shortPlugin.shared, audienceQuestions: true as const } }]);

		/** Puts a question of the slot's type on screen in the session, pinned as a session pins it, open or closed. */
		async function showSlot(sessionId: string, closed = false) {
			const [{ collectionId }] = await postgres.db
				.select({ collectionId: sessions.collectionId })
				.from(sessions)
				.where(eq(sessions.id, sessionId));
			const [question] = await postgres.db
				.insert(questions)
				.values({ collectionId, type: shortPlugin.type, position: 0, prompt: "Any questions?", content: {} })
				.returning({ id: questions.id });
			const [version] = await postgres.db
				.insert(questionVersions)
				.values({ questionId: question.id, collectionId, number: 1, type: shortPlugin.type, prompt: "Any questions?", content: {} })
				.returning({ id: questionVersions.id });
			await postgres.db
				.insert(sessionQuestions)
				.values({ sessionId, collectionId, questionId: question.id, questionVersionId: version.id });
			await postgres.db
				.update(sessions)
				.set({ currentQuestionId: question.id, questionClosed: closed })
				.where(eq(sessions.id, sessionId));
		}

		it("tells a student who joins, rejoins or reads back while a slot is open that Q&A is open", async () => {
			const store = createParticipantStore(postgres.db, { registry });
			const live = await session("SLOT23");
			await showSlot(live.id);

			const joined = await store.join("SLOT23", "Sam");
			const claims = { participantId: joined?.body.participant.id ?? "", sessionId: live.id };
			const rejoined = await store.join("SLOT23", "Sammy", claims);
			const current = await store.current(claims);

			for (const body of [joined?.body, rejoined?.body, current]) {
				expect(body?.session.qa).toEqual({ open: true, slot: true, perMinute: 5 });
			}
		});

		it("tells them it is a slot but closed once it closes, with Q&A off", async () => {
			const store = createParticipantStore(postgres.db, { registry });
			const live = await session("SLOT34");
			await showSlot(live.id, true);

			const joined = await store.join("SLOT34", "Sam");

			expect(joined?.body.session.qa).toEqual({ open: false, slot: true, perMinute: 5 });
		});

		it("is no slot when the registry's plugin for the type does not collect audience questions", async () => {
			const store = createParticipantStore(postgres.db, { registry: createServerRegistry([shortPlugin]) });
			const live = await session("SLOT45");
			await showSlot(live.id);

			const joined = await store.join("SLOT45", "Sam");

			expect(joined?.body.session.qa).toEqual({ open: false, slot: false, perMinute: 5 });
		});
	});
});
