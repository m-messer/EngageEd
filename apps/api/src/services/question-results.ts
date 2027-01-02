import { callPlugin } from "@engageed/plugin-host";
import type { QuestionEnvelope, QuestionResultsEnvelope } from "@engageed/shared";
import type { ServerRegistry } from "../registry";
import type { ResponseStore } from "./responses";
import type { ResultsQueue } from "./results-queue";

export type QuestionResultsOptions = {
	/** The installed plugins, which tally the answers. */
	registry: ServerRegistry;
	/** The stored answers and their checks. */
	responses: ResponseStore;
	/** The results' version (ADR-009). */
	resultsQueue: ResultsQueue;
};

/**
 * A question's results in the owner's session, as the instructor's results
 * route and the projector's screen give them: the stored answers and checks
 * (ADR-013), never a checker, tallied by the type's plugin, with the version
 * read before the answers, so the tally covers every answer up to it
 * (ADR-009). Undefined when no installed plugin can tally the question's type.
 * Throws `PluginFailedError` when the plugin fails while tallying.
 */
export async function tallyQuestionResults(
	{ registry, responses, resultsQueue }: QuestionResultsOptions,
	ownerId: string,
	sessionId: string,
	question: QuestionEnvelope,
): Promise<QuestionResultsEnvelope | undefined> {
	const version = await resultsQueue.version(sessionId, question.id);
	const { entries, groups } = await responses.answers(ownerId, sessionId, question.id);
	const summary = callPlugin(question.type, "tallying answers", () => registry.summarise(question, entries, groups));
	if (summary.status !== "ok") {
		return undefined;
	}
	return { ...summary.value, sessionId, questionId: question.id, version };
}
