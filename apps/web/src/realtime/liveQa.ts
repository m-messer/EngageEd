/**
 * realtime/liveQa.ts
 *
 * A session's audience questions as its instructor watches them (F18): read
 * with `GET …/qa` when the page loads and after every watch, since pushes
 * sent before it were missed, with the instructor room's `qa:asked` and
 * `qa:withdrawn` laid over them by id. A question pushed twice is held once.
 * A withdrawn question stays withdrawn for the page's lifetime, so a read
 * begun before the withdrawal, or a late push, never brings it back, and a
 * question pushed while a read is in flight is kept beside the read's reply.
 * A failed read keeps what is held and says why.
 */

import type { QaQuestion } from "@engageed/shared";
import { ref } from "vue";
import { errorMessage } from "@/api/client";
import { listSessionQa } from "@/api/sessions";

/** `sessionId` gives the session the questions are for: replies for any other are ignored. */
export function useLiveQa(sessionId: () => string | null) {
	/** The questions held, oldest first as read, then in the order pushed. */
	const questions = ref<QaQuestion[]>([]);
	/** A read is in flight. */
	const loading = ref(false);
	/** A read has succeeded since the last reset. */
	const loaded = ref(false);
	/** Why the latest read failed, as a sentence safe to show; "" when it did not. */
	const error = ref("");

	let latestRead = 0;
	let withdrawn = new Set<string>();
	/** The questions pushed since the latest read began, which its reply may not hold. */
	let askedDuringRead: QaQuestion[] = [];

	/** Takes a question from `qa:asked`, unless it is held or was withdrawn. */
	function takeAsked(question: QaQuestion) {
		if (withdrawn.has(question.id)) {
			return;
		}
		if (loading.value) {
			askedDuringRead.push(question);
		}
		if (!questions.value.some((held) => held.id === question.id)) {
			questions.value = [...questions.value, question];
		}
	}

	/** Takes a withdrawal from `qa:withdrawn`: the question goes, now and from any later read. */
	function takeWithdrawn(id: string) {
		withdrawn.add(id);
		questions.value = questions.value.filter((question) => question.id !== id);
	}

	/** Reads the session's questions again and lays what was pushed meanwhile over the reply. */
	async function refetch() {
		const session = sessionId();
		if (!session) {
			return;
		}
		const thisRead = ++latestRead;
		askedDuringRead = [];
		loading.value = true;
		try {
			const read = await listSessionQa(session);
			if (thisRead !== latestRead || sessionId() !== session) {
				return;
			}
			const readIds = new Set(read.map((question) => question.id));
			const pushed = askedDuringRead.filter((question) => !readIds.has(question.id));
			questions.value = [...read, ...pushed].filter((question) => !withdrawn.has(question.id));
			loaded.value = true;
			error.value = "";
		} catch (failure) {
			if (thisRead === latestRead) {
				error.value = errorMessage(failure);
			}
		} finally {
			if (thisRead === latestRead) {
				loading.value = false;
			}
		}
	}

	/** Holds nothing; any read in flight is ignored. */
	function reset() {
		latestRead++;
		withdrawn = new Set();
		askedDuringRead = [];
		questions.value = [];
		loading.value = false;
		loaded.value = false;
		error.value = "";
	}

	return { questions, loading, loaded, error, takeAsked, takeWithdrawn, refetch, reset };
}
