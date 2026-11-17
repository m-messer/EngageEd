/** The app's paths for a collection's questions. */

export function collectionPath(collectionId: string): string {
	return `/collections/${encodeURIComponent(collectionId)}`;
}

/** The editor for a new question of `type`. */
export function newQuestionPath(collectionId: string, type: string): string {
	return `${collectionPath(collectionId)}/questions/new?type=${encodeURIComponent(type)}`;
}

/** The editor for an existing question. */
export function editQuestionPath(collectionId: string, questionId: string): string {
	return `${collectionPath(collectionId)}/questions/${encodeURIComponent(questionId)}`;
}
