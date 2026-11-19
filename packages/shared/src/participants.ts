import { z } from "zod";
import { displayNameSchema } from "./auth.js";
import { joinCodeSchema, sessionSchema, sessionStateSchema, watchSessionAckSchema } from "./sessions.js";

/**
 * Students: they never sign in. Joining a live session by its code with a
 * display name makes them a participant of that one session, held by a signed
 * participant token in an httpOnly cookie (see ADR-008). The token keeps their
 * identity when the page reloads; it signs nobody in to an instructor route.
 */

/**
 * `POST /api/participants` request body. Joins the live session with that
 * code: 201 with the new participant and the participant cookie. A browser
 * whose token is already for that session gets 200 with the same participant,
 * renamed. An unknown code or an ended session's answers 404; too many joins
 * from one address answer 429 with Retry-After.
 */
export const joinSessionRequestSchema = z
	.object({
		joinCode: joinCodeSchema,
		displayName: displayNameSchema,
	})
	.strict();

export type JoinSessionRequest = z.infer<typeof joinSessionRequestSchema>;

/** A participant as they see themselves. */
export const participantSchema = z.object({
	id: z.uuid(),
	displayName: z.string(),
});

export type Participant = z.infer<typeof participantSchema>;

/**
 * The session a participant joined: its state, which is safe for students,
 * plus the code and title to show them. Never the instructor or the collection id.
 */
export const participantSessionSchema = sessionStateSchema.extend({
	joinCode: sessionSchema.shape.joinCode,
	collectionTitle: z.string(),
});

export type ParticipantSession = z.infer<typeof participantSessionSchema>;

/**
 * The body of joining (201 or 200) and the 200 body of
 * `GET /api/participants/me`, which answers for an ended session too. Without
 * a valid participant token, `me` answers 401 and clears the cookie.
 */
export const participantSessionResponseSchema = z.object({
	participant: participantSchema,
	session: participantSessionSchema,
});

export type ParticipantSessionResponse = z.infer<typeof participantSessionResponseSchema>;

/**
 * The acknowledgement of `student:watch`, which has no payload: the token
 * names the session. The same shape as `session:watch`'s.
 */
export const studentWatchAckSchema = watchSessionAckSchema;

export type StudentWatchAck = z.infer<typeof studentWatchAckSchema>;

/**
 * The sentence a `student:watch` ack carries when the socket holds no valid
 * participant token, or its participant no longer exists. Not worth retrying;
 * an outage gets `SESSION_SOCKET_ERRORS.serviceUnavailable` instead.
 */
export const PARTICIPANT_SOCKET_ERRORS = {
	notJoined: "You have not joined this session.",
} as const;

/** The web page a join link or QR code opens, for a code as stored (upper case). */
export function joinPath(joinCode: string): string {
	return `/join/${encodeURIComponent(joinCode)}`;
}
