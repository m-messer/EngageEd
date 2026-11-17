import { eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AuthUser } from "@engageed/shared";
import * as schema from "../db/schema";
import { users } from "../db/schema";
import { DependencyUnavailableError } from "./errors";
import { isPostgresUnavailable } from "./postgres";

/** An account with its password hash. Only the auth service ever sees one. */
export type UserCredentials = AuthUser & { passwordHash: string };

export type NewUserAccount = {
	/** Already normalised (trimmed, lower-cased) by `emailSchema`. */
	email: string;
	displayName: string;
	passwordHash: string;
};

/** Another account already has this email, in any letter case. */
export class EmailTakenError extends Error {
	constructor() {
		super("email already in use");
		this.name = "EmailTakenError";
	}
}

export type UserStore = {
	/** Throws `EmailTakenError` if the email is taken, decided by the unique index. */
	create(account: NewUserAccount): Promise<AuthUser>;
	/** Case-insensitive. */
	findCredentialsByEmail(email: string): Promise<UserCredentials | undefined>;
	findById(id: string): Promise<AuthUser | undefined>;
	/** Replaces the stored hash, for example with one made with newer parameters. */
	updatePasswordHash(id: string, passwordHash: string): Promise<void>;
};

const UNIQUE_VIOLATION = "23505";
const INVALID_TEXT_REPRESENTATION = "22P02";
const EMAIL_UNIQUE_INDEX = "users_email_lower_unique";

type PgErrorFields = { code?: unknown; constraint?: unknown; message?: unknown };

/** The driver's error, whether or not Drizzle wrapped it in a DrizzleQueryError. */
function driverError(error: unknown): PgErrorFields {
	if (typeof error !== "object" || error === null) {
		return {};
	}
	const cause = (error as { cause?: unknown }).cause;
	if ("params" in error && typeof cause === "object" && cause !== null) {
		return cause as PgErrorFields;
	}
	return error as PgErrorFields;
}

/**
 * What a failed query throws: `DependencyUnavailableError` (a 503) when
 * Postgres is unreachable, otherwise an error that is safe to log. Neither
 * carries the query's parameters.
 */
function queryFailure(operation: string, error: unknown): Error {
	const safe = safeError(operation, error);
	return isPostgresUnavailable(error) ? new DependencyUnavailableError("postgres", safe) : safe;
}

/**
 * A replacement for a failed query's error that is safe to log. Drizzle's
 * wrapper lists the query parameters, which include the password hash and
 * the email, and Postgres's `detail` can repeat the whole row. This keeps the
 * operation, the SQLSTATE or socket error code, the constraint name and the
 * driver's own message, which names neither parameters nor row values.
 */
function safeError(operation: string, error: unknown): Error {
	if (typeof error === "object" && error !== null && "params" in error && !("cause" in error)) {
		return new Error(`users: ${operation} failed`);
	}
	const { code, constraint, message } = driverError(error);
	const parts = [code, constraint, message].filter((part) => typeof part === "string" && part !== "");
	return new Error(`users: ${operation} failed: ${parts.join(" ")}`);
}

const publicColumns = {
	id: users.id,
	email: users.email,
	displayName: users.displayName,
};

export function createUserStore(db: NodePgDatabase<typeof schema>): UserStore {
	return {
		async create(account) {
			try {
				const [created] = await db.insert(users).values(account).returning(publicColumns);
				return created;
			} catch (error) {
				const { code, constraint } = driverError(error);
				if (code === UNIQUE_VIOLATION && constraint === EMAIL_UNIQUE_INDEX) {
					throw new EmailTakenError();
				}
				throw queryFailure("insert", error);
			}
		},

		async findCredentialsByEmail(email) {
			try {
				const [found] = await db
					.select({ ...publicColumns, passwordHash: users.passwordHash })
					.from(users)
					// Matches the expression of users_email_lower_unique, so the index is used.
					.where(sql`lower(${users.email}) = lower(${email})`)
					.limit(1);
				return found;
			} catch (error) {
				throw queryFailure("lookup by email", error);
			}
		},

		async findById(id) {
			try {
				const [found] = await db.select(publicColumns).from(users).where(eq(users.id, id)).limit(1);
				return found;
			} catch (error) {
				// A session can only hold an id we issued, but never 500 on a malformed one.
				if (driverError(error).code === INVALID_TEXT_REPRESENTATION) {
					return undefined;
				}
				throw queryFailure("lookup by id", error);
			}
		},

		async updatePasswordHash(id, passwordHash) {
			try {
				await db.update(users).set({ passwordHash }).where(eq(users.id, id));
			} catch (error) {
				throw queryFailure("update password hash", error);
			}
		},
	};
}
