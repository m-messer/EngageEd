import { sql, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { type ParticipantSessionResponse, sessionStatusSchema } from "@engageed/shared";
import * as schema from "../db/schema";
import { collections, participants, sessionStatus, sessions } from "../db/schema";
import type { ParticipantClaims } from "./participant-tokens";
import { queryFailure } from "./pg-errors";

/**
 * Students who joined a session (ADR-008). The store trusts the claims it is
 * given: the route verifies the participant token before calling it.
 */
export type ParticipantStore = {
	/**
	 * Joins the live session with `joinCode` (already upper case) as
	 * `displayName`. When `rejoin` names a participant of that same session,
	 * renames them (`created: false`); otherwise adds a participant. Undefined
	 * when no live session has the code. One statement each, which locks the
	 * session row, so a join racing the session's end never lands in it.
	 */
	join(
		joinCode: string,
		displayName: string,
		rejoin?: ParticipantClaims,
	): Promise<{ body: ParticipantSessionResponse; created: boolean } | undefined>;
	/** The participant and their session, live or ended; undefined if either is gone. */
	current(claims: ParticipantClaims): Promise<ParticipantSessionResponse | undefined>;
};

const STORE = "participants";

type Db = NodePgDatabase<typeof schema>;

type Row = {
	participant_id: string;
	display_name: string;
	session_id: string;
	join_code: string;
	status: (typeof sessionStatus.enumValues)[number];
	current_question_id: string | null;
	updated_at: Date | string;
	collection_title: string;
};

function toResponse(row: Row): ParticipantSessionResponse {
	// The database's enum also has `draft`, which students never see.
	const status = sessionStatusSchema.safeParse(row.status);
	if (!status.success) {
		throw new Error(`${STORE}: session has status ${row.status}`);
	}
	return {
		participant: { id: row.participant_id, displayName: row.display_name },
		session: {
			sessionId: row.session_id,
			status: status.data,
			currentQuestionId: row.current_question_id,
			updatedAt: new Date(row.updated_at).toISOString(),
			joinCode: row.join_code,
			collectionTitle: row.collection_title,
		},
	};
}

/**
 * The live session with `joinCode` (and `sessionId`, when given) and its
 * collection's title, its row locked FOR SHARE: a concurrent end makes this
 * wait for its commit, and Postgres then re-checks `status = 'live'` against
 * the ended row. Every interpolated value is a bound parameter.
 */
function liveSession(joinCode: string, sessionId?: string): SQL {
	const ofSession = sessionId === undefined ? sql`` : sql`and s.id = ${sessionId}`;
	return sql`select s.id, s.join_code, s.status, s.current_question_id, s.updated_at, c.title as collection_title
		from ${sessions} s join ${collections} c on c.id = s.collection_id
		where s.join_code = ${joinCode} and s.status = 'live' ${ofSession}
		for share of s`;
}

/** Selects `changed` (participant rows) with the session in `live`. */
const withSession = (changed: SQL) => sql`select changed.id as participant_id, changed.display_name,
		live.id as session_id, live.join_code, live.status, live.current_question_id, live.updated_at, live.collection_title
	from (${changed}) changed cross join live`;

export function createParticipantStore(db: Db): ParticipantStore {
	async function first(operation: string, statement: SQL): Promise<ParticipantSessionResponse | undefined> {
		let rows: Row[];
		try {
			rows = (await db.execute<Row>(statement)).rows;
		} catch (error) {
			throw queryFailure(STORE, operation, error);
		}
		return rows[0] && toResponse(rows[0]);
	}

	function rename(joinCode: string, displayName: string, { participantId, sessionId }: ParticipantClaims) {
		return first(
			"rename",
			sql`with live as (${liveSession(joinCode, sessionId)}),
				renamed as (update ${participants} p set display_name = ${displayName} from live
					where p.id = ${participantId} and p.session_id = live.id returning p.id, p.display_name)
				${withSession(sql`select * from renamed`)}`,
		);
	}

	function add(joinCode: string, displayName: string) {
		return first(
			"join",
			sql`with live as (${liveSession(joinCode)}),
				added as (insert into ${participants} (session_id, display_name) select id, ${displayName} from live
					returning id, display_name)
				${withSession(sql`select * from added`)}`,
		);
	}

	return {
		async join(joinCode, displayName, rejoin) {
			if (rejoin) {
				const renamed = await rename(joinCode, displayName, rejoin);
				if (renamed) {
					return { body: renamed, created: false };
				}
			}
			const added = await add(joinCode, displayName);
			return added && { body: added, created: true };
		},

		current({ participantId, sessionId }) {
			return first(
				"lookup",
				sql`select p.id as participant_id, p.display_name, s.id as session_id, s.join_code, s.status,
						s.current_question_id, s.updated_at, c.title as collection_title
					from ${participants} p join ${sessions} s on s.id = p.session_id
						join ${collections} c on c.id = s.collection_id
					where p.id = ${participantId} and p.session_id = ${sessionId} and s.status in ('live', 'ended')`,
			);
		},
	};
}
