import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { participantSessionResponseSchema } from "@engageed/shared";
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

	const query = async (text: string, params: unknown[] = []) => (await postgres.db.$client.query(text, params)).rows;

	/** A session of a new collection titled "Week 6", with the given code and status. */
	async function session(joinCode: string, status: "live" | "ended" = "live") {
		const [{ id: owner }] = await query(
			"insert into users (oidc_issuer, oidc_subject, email, display_name) values ('https://idp.example.test', $1, $2, 'Ada') returning id",
			[randomUUID(), `${randomUUID()}@example.org`],
		);
		const [{ id: collectionId }] = await query("insert into collections (owner_id, title) values ($1, 'Week 6') returning id", [
			owner,
		]);
		const [row] = await query(
			`insert into sessions (owner_id, collection_id, join_code, status, started_at, ended_at)
				values ($1, $2, $3, $4::session_status, now(), case when $4::text = 'ended' then now() end) returning id, updated_at`,
			[owner, collectionId, joinCode, status],
		);
		return { id: row.id as string, updatedAt: new Date(row.updated_at).toISOString() };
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
		await query("truncate users cascade");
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
					updatedAt: live.updatedAt,
					joinCode: "ABC234",
					collectionTitle: "Week 6",
				},
			});
			expect(await query("select id, display_name from participants")).toEqual([
				{ id: joined?.body.participant.id, display_name: "Sam" },
			]);
		});

		it("answers undefined, adding nobody, for an unknown code or an ended session's", async () => {
			const store = createParticipantStore(postgres.db);
			await session("ENDED2", "ended");

			expect(await store.join("ENDED2", "Sam")).toBeUndefined();
			expect(await store.join("NOPE23", "Sam")).toBeUndefined();
			expect(await query("select id from participants")).toEqual([]);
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
			expect(await query("select display_name from participants")).toEqual([{ display_name: `${name} "again"` }]);
		});

		it("renames the participant the claims name when they are of that session", async () => {
			const store = createParticipantStore(postgres.db);
			const live = await session("ABC234");
			const first = await store.join("ABC234", "Sam");
			const participantId = first?.body.participant.id ?? "";

			const again = await store.join("ABC234", "Samantha", { participantId, sessionId: live.id });

			expect(again?.created).toBe(false);
			expect(again?.body.participant).toEqual({ id: participantId, displayName: "Samantha" });
			expect(await query("select id, display_name from participants")).toEqual([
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
			await query("update sessions set status = 'ended', ended_at = now() where id = $1", [live.id]);

			const again = await store.join("ABC234", "Samantha", { participantId: first?.body.participant.id ?? "", sessionId: live.id });

			expect(again).toBeUndefined();
			expect(await query("select display_name from participants")).toEqual([{ display_name: "Sam" }]);
		});
	});

	describe("current", () => {
		it("answers the participant and their session, ended or not", async () => {
			const store = createParticipantStore(postgres.db);
			const live = await session("ABC234");
			const joined = await store.join("ABC234", "Sam");
			const claims = { participantId: joined?.body.participant.id ?? "", sessionId: live.id };
			await query("update sessions set status = 'ended', ended_at = now() where id = $1", [live.id]);

			const current = await store.current(claims);

			expect(current?.participant).toEqual(joined?.body.participant);
			expect(current?.session).toMatchObject({ sessionId: live.id, status: "ended", collectionTitle: "Week 6" });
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
});
