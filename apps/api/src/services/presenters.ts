import { createHash, randomInt } from "node:crypto";
import { and, count, eq, isNull, ne } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";
import {
	PRESENTER_CODE_ALPHABET,
	PRESENTER_CODE_LENGTH,
	PRESENTER_CODE_TTL_SECONDS,
	PRESENTER_CODES_PER_SESSION,
} from "@engageed/shared";
import { databaseNow, schema, sessionPresenters, sessions } from "@engageed/db";
import { DependencyUnavailableError } from "./errors";
import { SessionEndedError, SessionNotFoundError } from "./live-sessions";
import { driverError, INVALID_TEXT_REPRESENTATION, queryFailure } from "./pg-errors";
import type { PresenterClaims } from "./presenter-tokens";

/**
 * Pairing projectors with a live session (ADR-017). The owner asks for a
 * single-use code; Valkey keeps only its SHA-256, naming the session, for the
 * code's life; a device that gives the code uses it up and gets a
 * `session_presenters` row, which its presenter token names.
 */

export type PresenterStoreOptions = {
	/** A request connection (`createRequestRedisConnection`), so an outage answers 503 quickly. */
	redis: Redis;
	/** Prepended to every key the store writes; `engageed:` when left out. */
	keyPrefix?: string;
	/** How long a code can be used; PRESENTER_CODE_TTL_SECONDS when left out. */
	codeTtlSeconds?: number;
};

export type PresenterCode = { code: string; expiresAt: Date };

export type PresenterStore = {
	/**
	 * A new code for the owner's live session. Throws SessionNotFoundError for
	 * a session that is not the owner's, does not exist or is not a UUID, and
	 * SessionEndedError for an ended one.
	 */
	createCode(ownerId: string, sessionId: string): Promise<PresenterCode>;
	/**
	 * Uses up `code`, as the pairing schema normalises it, and pairs a new
	 * projector with its session: the claims of its presenter token. Undefined
	 * for a code that was never given, has been used or has expired, or whose
	 * session is no longer live, without saying which. `replacing`, the
	 * verified claims of the device's old presenter token, of any session,
	 * has its row revoked in the same transaction, so a device that pairs
	 * again counts once; a pairing that fails revokes nothing.
	 */
	pair(code: string, replacing?: PresenterClaims): Promise<PresenterClaims | undefined>;
	/**
	 * Revokes every projector paired with the owner's session, live or ended,
	 * and gives the ids of the rows it revoked, so their sockets can be
	 * dropped; a row already revoked keeps its time and is not among them.
	 * It holds the session row while it revokes, so a pairing under way either
	 * finishes first and is revoked with the rest or waits, and then deletes
	 * the session's unused codes. Throws SessionNotFoundError as createCode
	 * does, and DependencyUnavailableError when Valkey fails to delete the
	 * codes, after the revocation has committed: calling it again deletes them.
	 */
	disconnect(ownerId: string, sessionId: string): Promise<string[]>;
	/** How many projectors are paired with the owner's session now. Throws SessionNotFoundError as createCode does. */
	count(ownerId: string, sessionId: string): Promise<number>;
};

const STORE = "presenters";

/** How many times a new code is drawn when it is already some session's unused code. */
const CODE_ATTEMPTS = 5;

type Db = NodePgDatabase<typeof schema>;

// KEYS[1]: the new code's key. KEYS[2]: the session's list of its codes' digests, oldest first.
// ARGV[1]: the session's id. ARGV[2]: the code's life in ms. ARGV[3]: the new code's digest.
// ARGV[4]: the prefix of every code's key. ARGV[5]: how many unused codes a session keeps.
// Returns 0, changing nothing, when the new code is already in use; else 1.
// The script also builds the keys of the session's older codes from the prefix and
// their digests, and deletes them, without declaring those keys in KEYS. A cluster
// would refuse or misroute that, so the store needs a single Valkey node, as the
// rest of EngageEd does (ADR-017).
const ISSUE_SCRIPT = `
if redis.call("EXISTS", KEYS[1]) == 1 then return 0 end
local unused = {}
for _, digest in ipairs(redis.call("LRANGE", KEYS[2], 0, -1)) do
	if redis.call("EXISTS", ARGV[4] .. digest) == 1 then
		table.insert(unused, digest)
	end
end
while #unused >= tonumber(ARGV[5]) do
	redis.call("DEL", ARGV[4] .. table.remove(unused, 1))
end
table.insert(unused, ARGV[3])
redis.call("DEL", KEYS[2])
redis.call("RPUSH", KEYS[2], unpack(unused))
redis.call("SET", KEYS[1], ARGV[1], "PX", ARGV[2])
redis.call("PEXPIRE", KEYS[2], ARGV[2])
return 1
`;

// KEYS[1]: the session's list of its codes' digests. ARGV[1]: the prefix of every code's key.
// Deletes every code of the list, used or not, and the list, keeping to ISSUE_SCRIPT's layout
// and, like it, building the codes' keys without declaring them, so on a single Valkey node.
const DELETE_CODES_SCRIPT = `
for _, digest in ipairs(redis.call("LRANGE", KEYS[1], 0, -1)) do
	redis.call("DEL", ARGV[1] .. digest)
end
redis.call("DEL", KEYS[1])
return 1
`;

/** PRESENTER_CODE_LENGTH characters of PRESENTER_CODE_ALPHABET, from the crypto random source. */
function newPresenterCode(): string {
	let code = "";
	for (let index = 0; index < PRESENTER_CODE_LENGTH; index++) {
		code += PRESENTER_CODE_ALPHABET[randomInt(PRESENTER_CODE_ALPHABET.length)];
	}
	return code;
}

const digestOf = (code: string) => createHash("sha256").update(code).digest("hex");

/** The owner's session `sessionId`, unless it is a draft: drafts are no one's session here. */
const ownedBy = (ownerId: string, sessionId: string) => and(eq(sessions.id, sessionId), eq(sessions.ownerId, ownerId), ne(sessions.status, "draft"));

const isMalformedId = (error: unknown) => driverError(error).code === INVALID_TEXT_REPRESENTATION;

export function createPresenterStore(
	db: Db,
	{ redis, keyPrefix = "engageed:", codeTtlSeconds = PRESENTER_CODE_TTL_SECONDS }: PresenterStoreOptions,
): PresenterStore {
	const codeKeyPrefix = `${keyPrefix}presenter:code:`;
	const codesKey = (sessionId: string) => `${keyPrefix}presenter:codes:${sessionId}`;
	const valkeyUnavailable = (error: unknown): never => {
		throw new DependencyUnavailableError("valkey", error);
	};

	/** The status of the owner's session, or undefined when it is not theirs, does not exist or is a draft. */
	async function statusOf(ownerId: string, sessionId: string) {
		try {
			const [row] = await db
				.select({ id: sessions.id, status: sessions.status })
				.from(sessions)
				.where(ownedBy(ownerId, sessionId));
			return row;
		} catch (error) {
			if (isMalformedId(error)) {
				return undefined;
			}
			throw queryFailure(STORE, "lookup", error);
		}
	}

	/** The id of the owner's session, as a subquery or a read, or nothing. */
	const ownedSession = (database: Pick<Db, "select">, ownerId: string, sessionId: string) =>
		database.select({ id: sessions.id }).from(sessions).where(ownedBy(ownerId, sessionId));

	return {
		async createCode(ownerId, sessionId) {
			const session = await statusOf(ownerId, sessionId);
			if (session === undefined) {
				throw new SessionNotFoundError();
			}
			if (session.status !== "live") {
				throw new SessionEndedError();
			}
			const ttlMs = codeTtlSeconds * 1000;
			for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
				const code = newPresenterCode();
				const digest = digestOf(code);
				const expiresAt = new Date(Date.now() + ttlMs);
				const issued = await redis
					.eval(ISSUE_SCRIPT, 2, `${codeKeyPrefix}${digest}`, codesKey(session.id), session.id, ttlMs, digest, codeKeyPrefix, PRESENTER_CODES_PER_SESSION)
					.catch(valkeyUnavailable);
				if (issued === 1) {
					return { code, expiresAt };
				}
			}
			throw new Error(`${STORE}: every code drawn was already in use`);
		},

		async pair(code, replacing) {
			const sessionId = await redis.getdel(`${codeKeyPrefix}${digestOf(code)}`).catch(valkeyUnavailable);
			if (sessionId === null) {
				return undefined;
			}
			try {
				return await db.transaction(async (tx) => {
					// Only while the session is live: the share lock holds off an end,
					// whose update waits for this commit and then finds the row paired.
					const [live] = await tx
						.select({ id: sessions.id })
						.from(sessions)
						.where(and(eq(sessions.id, sessionId), eq(sessions.status, "live")))
						.for("share");
					if (live === undefined) {
						return undefined;
					}
					if (replacing !== undefined) {
						await tx
							.update(sessionPresenters)
							.set({ revokedAt: databaseNow() })
							.where(and(eq(sessionPresenters.id, replacing.presenterId), isNull(sessionPresenters.revokedAt)));
					}
					const [row] = await tx
						.insert(sessionPresenters)
						.values({ sessionId: live.id })
						.returning({ id: sessionPresenters.id, sessionId: sessionPresenters.sessionId });
					return { presenterId: row.id, sessionId: row.sessionId };
				});
			} catch (error) {
				throw queryFailure(STORE, "pair", error);
			}
		},

		async disconnect(ownerId, sessionId) {
			let revoked: { sessionId: string; ids: string[] } | undefined;
			try {
				revoked = await db.transaction(async (tx) => {
					// The lock a pairing shares: one that holds it commits first and its
					// row is revoked below; one that comes after waits for this commit.
					const [owned] = await ownedSession(tx, ownerId, sessionId).for("update");
					if (owned === undefined) {
						return undefined;
					}
					const rows = await tx
						.update(sessionPresenters)
						.set({ revokedAt: databaseNow() })
						.where(and(eq(sessionPresenters.sessionId, owned.id), isNull(sessionPresenters.revokedAt)))
						.returning({ id: sessionPresenters.id });
					return { sessionId: owned.id, ids: rows.map((row) => row.id) };
				});
			} catch (error) {
				if (!isMalformedId(error)) {
					throw queryFailure(STORE, "disconnect", error);
				}
			}
			if (revoked === undefined) {
				throw new SessionNotFoundError();
			}
			// After the commit, so a Valkey failure leaves the rows revoked; it is
			// still a 503, as a code left working is what disconnecting is for.
			await redis.eval(DELETE_CODES_SCRIPT, 1, codesKey(revoked.sessionId), codeKeyPrefix).catch(valkeyUnavailable);
			return revoked.ids;
		},

		async count(ownerId, sessionId) {
			let row: { paired: number } | undefined;
			try {
				[row] = await db
					.select({ paired: count(sessionPresenters.id) })
					.from(sessions)
					.leftJoin(sessionPresenters, and(eq(sessionPresenters.sessionId, sessions.id), isNull(sessionPresenters.revokedAt)))
					.where(ownedBy(ownerId, sessionId))
					.groupBy(sessions.id);
			} catch (error) {
				if (!isMalformedId(error)) {
					throw queryFailure(STORE, "count", error);
				}
			}
			if (row === undefined) {
				throw new SessionNotFoundError();
			}
			return row.paired;
		},
	};
}
