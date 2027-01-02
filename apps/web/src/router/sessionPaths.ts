/** The app's path for a live session's page. */
export function sessionPath(sessionId: string): string {
	return `/sessions/${encodeURIComponent(sessionId)}`;
}

/** The app's path for a session's review page. */
export function sessionReviewPath(sessionId: string): string {
	return `${sessionPath(sessionId)}/review`;
}

/** The app's path for a session's presenter view, in the instructor's own window (ADR-017). */
export function sessionPresenterPath(sessionId: string): string {
	return `${sessionPath(sessionId)}/present`;
}
