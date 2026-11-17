import { eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AuthUser } from "@engageed/shared";
import * as schema from "../db/schema";
import { users } from "../db/schema";
import {
	driverError,
	INVALID_TEXT_REPRESENTATION,
	queryFailure as pgQueryFailure,
	UNIQUE_VIOLATION,
} from "./pg-errors";

/** Who the identity provider says signed in, already validated by the auth service. */
export type Identity = {
	issuer: string;
	subject: string;
	/** Already normalised (trimmed, lower-cased) by `emailSchema`. */
	email: string;
	displayName: string;
};

/**
 * The email already belongs to an instructor with another (issuer, subject).
 * Accounts are never linked by email: the sign-in is refused.
 */
export class EmailConflictError extends Error {
	constructor() {
		super("email belongs to another identity");
		this.name = "EmailConflictError";
	}
}

export type UserStore = {
	/**
	 * Creates the instructor for this identity, or refreshes their email and
	 * display name if they exist, in one statement. Throws
	 * `EmailConflictError` if another identity has the email.
	 */
	upsertFromIdentity(identity: Identity): Promise<AuthUser>;
	findById(id: string): Promise<AuthUser | undefined>;
};

const EMAIL_UNIQUE_INDEX = "users_email_lower_unique";

function queryFailure(operation: string, error: unknown): Error {
	return pgQueryFailure("users", operation, error);
}

const publicColumns = {
	id: users.id,
	email: users.email,
	displayName: users.displayName,
};

export function createUserStore(db: NodePgDatabase<typeof schema>): UserStore {
	return {
		async upsertFromIdentity({ issuer, subject, email, displayName }) {
			try {
				const [user] = await db
					.insert(users)
					.values({ oidcIssuer: issuer, oidcSubject: subject, email, displayName })
					.onConflictDoUpdate({
						target: [users.oidcIssuer, users.oidcSubject],
						set: {
							email: sql`excluded.email`,
							displayName: sql`excluded.display_name`,
							// $onUpdate does not run for ON CONFLICT DO UPDATE. Once
							// db/timestamps.ts exists this becomes touchUpdatedAt(users).
							updatedAt: sql`greatest(now(), ${users.updatedAt} + interval '1 millisecond')`,
						},
					})
					.returning(publicColumns);
				return user;
			} catch (error) {
				const { code, constraint } = driverError(error);
				// Raised by the insert and by the update alike.
				if (code === UNIQUE_VIOLATION && constraint === EMAIL_UNIQUE_INDEX) {
					throw new EmailConflictError();
				}
				throw queryFailure("upsert", error);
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
	};
}
