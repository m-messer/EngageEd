/**
 * realtime/liveResults.ts
 *
 * The results of one question in a live session, as its instructor watches
 * them: fetched with `GET results` when the question is shown (it opens, the
 * page loads with it open, or the socket rewatches), then kept up to date by
 * the instructor room's `session:results` pushes. Replies and pushes can
 * arrive in any order, so whichever has the highest `version` wins and an
 * equal or lower one is dropped. Pushes and replies for any other question
 * are ignored: the results shown stay until another question is shown.
 *
 * Each reply also carries the question as this session showed it (ADR-010):
 * its prompt and options may differ from the question as it is now, so the
 * results are drawn against it. Pushes carry only tallies and leave it alone.
 * The latest fetch's question wins, since a reopen can move the session to a
 * newer version without a newer tally; an older reply gives one only while
 * none is held.
 */

import type { QuestionEnvelope as Question, QuestionResultsEnvelope as QuestionResults } from "@engageed/shared";
import { ref } from "vue";
import { errorMessage } from "@/api/client";
import { getQuestionResults } from "@/api/sessions";

/** `sessionId` gives the session the results are for: replies for any other are ignored. */
export function useLiveResults(sessionId: () => string | null) {
	/** The question whose results are shown, or null before any. */
	const questionId = ref<string | null>(null);
	const results = ref<QuestionResults | null>(null);
	/** The question shown as this session showed it, from the latest results reply; null before any. */
	const question = ref<Question | null>(null);
	/** A fetch is in flight. */
	const loading = ref(false);
	/** Why the latest fetch failed, as a sentence safe to show; "" when it did not. */
	const error = ref("");

	let latestFetch = 0;

	/** Takes results from a push or a reply if they are for the question shown and newer than those held. */
	function take(incoming: QuestionResults) {
		if (incoming.questionId !== questionId.value) {
			return;
		}
		if (results.value && incoming.version <= results.value.version) {
			return;
		}
		results.value = incoming;
		error.value = "";
	}

	/** Fetches the results of the question shown. */
	async function refetch() {
		const session = sessionId();
		const shown = questionId.value;
		if (!session || !shown) {
			return;
		}
		const thisFetch = ++latestFetch;
		loading.value = true;
		try {
			const fetched = await getQuestionResults(session, shown);
			if (sessionId() === session && questionId.value === shown) {
				take(fetched.results);
				if (thisFetch === latestFetch || question.value === null) {
					question.value = fetched.question;
				}
			}
			if (thisFetch === latestFetch) {
				error.value = "";
			}
		} catch (failure) {
			if (thisFetch === latestFetch) {
				error.value = errorMessage(failure);
			}
		} finally {
			if (thisFetch === latestFetch) {
				loading.value = false;
			}
		}
	}

	/** Shows a question's results: another question's are dropped first. Fetches either way. */
	function show(id: string) {
		if (id !== questionId.value) {
			questionId.value = id;
			results.value = null;
			question.value = null;
			error.value = "";
		}
		void refetch();
	}

	/** Shows nothing; any fetch in flight is ignored. */
	function reset() {
		latestFetch++;
		questionId.value = null;
		results.value = null;
		question.value = null;
		loading.value = false;
		error.value = "";
	}

	return { questionId, results, question, loading, error, take, refetch, show, reset };
}
