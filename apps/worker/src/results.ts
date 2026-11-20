import type { Pool } from "pg";
import type { Redis } from "ioredis";
import {
	type Answer,
	answerSchema,
	type QuestionResults,
	questionSchema,
	RESULTS_KEY_TTL_SECONDS,
	resultsDoneKey,
	resultsJobSchema,
	resultsSeqKey,
	sessionInstructorRoom,
	summariseResponses,
} from "@engageed/shared";

/*
 * Live results (ADR-009): tallies a question's answers in a session and
 * pushes them, versioned by the question's `seq` counter, to the session's
 * instructor room. The processor takes its database, counters and emitter as
 * arguments so tests can call it directly.
 */

/** A question as stored: its `type` and its raw `content` column. */
export type StoredQuestion = { type: string; content: unknown };

export type ResultsDatabase = {
	/** The question, if it is one of the session's collection's questions; else null. */
	question(sessionId: string, questionId: string): Promise<StoredQuestion | null>;
	/** Every stored `answer` to the question in that session, unparsed. */
	answers(sessionId: string, questionId: string): Promise<unknown[]>;
};

export type ResultsCounters = {
	/** The `done` counter, 0 when it does not exist. */
	done(sessionId: string, questionId: string): Promise<number>;
	/** The `seq` counter, 0 when it does not exist. */
	seq(sessionId: string, questionId: string): Promise<number>;
	/** done = max(done, version), atomically, with the counters' TTL. */
	markDone(sessionId: string, questionId: string, version: number): Promise<void>;
	/**
	 * After the counters were reset: done = version while seq is still below
	 * done, else done = max(done, version) as markDone; atomically, with the
	 * counters' TTL.
	 */
	resetDone(sessionId: string, questionId: string, version: number): Promise<void>;
};

export type ResultsEmit = (room: string, event: "session:results", results: QuestionResults) => void;

export type ResultsProcessorDeps = {
	db: ResultsDatabase;
	counters: ResultsCounters;
	emit: ResultsEmit;
	log?: (message: string) => void;
};

type ParsedQuestion = Parameters<typeof summariseResponses>[0];

/** The stored question checked with its type's stored content schema, or undefined. */
function parseQuestion({ type, content }: StoredQuestion): ParsedQuestion | undefined {
	const schema = questionSchema.options.find((option) => option.shape.type.value === type);
	const parsed = schema?.shape.content.safeParse(content);
	return parsed?.success ? ({ type, content: parsed.data } as ParsedQuestion) : undefined;
}

/**
 * Tallies one results job; `data` is the job's data (resultsJobSchema). See
 * ADR-009 for why reading `seq` before Postgres loses no answer. Rejects when
 * the data does not parse or a read fails; the producer adds jobs with
 * retries, so BullMQ runs a rejected job again after a backoff.
 *
 * Counter resets (ADR-009, "Known limitation"): `done` is only ever set to a
 * value read from `seq`, and `seq` only grows, so while the counters are
 * intact `done <= seq`. `done` is read before `seq`, so a `seq` below the
 * `done` read means the counters were lost or restored older while `done`
 * survived, never a race. Then `done` says nothing about this job's answer:
 * the job is tallied anyway, pushed with the current `seq`, and resetDone
 * sets `done` down to it. resetDone checks `seq < done` again in the same
 * script, so of several jobs racing through a reset only those still seeing
 * the reset lower `done`; once one has, the rest take max, as markDone.
 * Normal operation never takes this path, so it keeps its guarantees.
 */
export function createResultsProcessor({ db, counters, emit, log = console.log }: ResultsProcessorDeps) {
	return async (data: unknown): Promise<void> => {
		const { sessionId, questionId, seq } = resultsJobSchema.parse(data);
		const done = await counters.done(sessionId, questionId);
		const version = await counters.seq(sessionId, questionId);
		const countersReset = version < done;
		if (!countersReset && done >= seq) {
			// A tally with a version of at least `seq` was pushed, and so counted this answer.
			return;
		}
		const [stored, rawAnswers] = await Promise.all([db.question(sessionId, questionId), db.answers(sessionId, questionId)]);
		const question = stored === null ? undefined : parseQuestion(stored);
		if (question === undefined) {
			// Not marked done: no push covers this answer, and no later job's would either.
			log("results: no such question in the session; job skipped");
			return;
		}
		const answers: Answer[] = [];
		for (const raw of rawAnswers) {
			const parsed = answerSchema.safeParse(raw);
			if (parsed.success) {
				answers.push(parsed.data);
			}
		}
		if (answers.length < rawAnswers.length) {
			// The count only: an answer's value is never logged.
			log(`results: left out ${rawAnswers.length - answers.length} stored answers that do not parse`);
		}
		emit(sessionInstructorRoom(sessionId), "session:results", {
			sessionId,
			questionId,
			version,
			...summariseResponses(question, answers),
		} as QuestionResults);
		if (countersReset) {
			await counters.resetDone(sessionId, questionId, version);
		} else {
			await counters.markDone(sessionId, questionId, version);
		}
	};
}

/** The two reads, as raw parameterised SQL (the worker does not share the API's Drizzle schema). */
export function createResultsDatabase(pool: Pool): ResultsDatabase {
	return {
		async question(sessionId, questionId) {
			const { rows } = await pool.query<StoredQuestion>(
				`select q.type, q.content
					from sessions s join questions q on q.collection_id = s.collection_id
					where s.id = $1 and q.id = $2`,
				[sessionId, questionId],
			);
			return rows[0] ?? null;
		},
		async answers(sessionId, questionId) {
			const { rows } = await pool.query<{ answer: unknown }>(
				"select answer from responses where session_id = $1 and question_id = $2",
				[sessionId, questionId],
			);
			return rows.map((row) => row.answer);
		},
	};
}

/** done = max(done, ARGV[1]), refreshing the key's TTL to ARGV[2] seconds. */
const MARK_DONE_SCRIPT = `
local done = tonumber(redis.call("GET", KEYS[1]) or "0")
if tonumber(ARGV[1]) > done then
	redis.call("SET", KEYS[1], ARGV[1])
end
redis.call("EXPIRE", KEYS[1], ARGV[2])
return 0
`;

/**
 * KEYS[1] done, KEYS[2] seq: done = ARGV[1] while seq is below done (the
 * counters were reset), else done = max(done, ARGV[1]); refreshes done's TTL
 * to ARGV[2] seconds.
 */
const RESET_DONE_SCRIPT = `
local done = tonumber(redis.call("GET", KEYS[1]) or "0")
local seq = tonumber(redis.call("GET", KEYS[2]) or "0")
if seq < done or tonumber(ARGV[1]) > done then
	redis.call("SET", KEYS[1], ARGV[1])
end
redis.call("EXPIRE", KEYS[1], ARGV[2])
return 0
`;

/** The `seq` and `done` counters on Valkey (resultsSeqKey, resultsDoneKey). */
export function createResultsCounters(redis: Redis): ResultsCounters {
	const read = async (key: string) => Number((await redis.get(key)) ?? 0);
	return {
		done: (sessionId, questionId) => read(resultsDoneKey(sessionId, questionId)),
		seq: (sessionId, questionId) => read(resultsSeqKey(sessionId, questionId)),
		async markDone(sessionId, questionId, version) {
			await redis.eval(MARK_DONE_SCRIPT, 1, resultsDoneKey(sessionId, questionId), version, RESULTS_KEY_TTL_SECONDS);
		},
		async resetDone(sessionId, questionId, version) {
			await redis.eval(
				RESET_DONE_SCRIPT,
				2,
				resultsDoneKey(sessionId, questionId),
				resultsSeqKey(sessionId, questionId),
				version,
				RESULTS_KEY_TTL_SECONDS,
			);
		},
	};
}
