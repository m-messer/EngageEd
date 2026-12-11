import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import type { Redis } from "ioredis";
import { answerGroups, questionVersions, responses, schema, sessionQuestions } from "@engageed/db";
import {
	type Answer,
	type AnswerEvaluation,
	answerEvaluationSchema,
	type AnswerGroup,
	answerSchema,
	type QuestionResults,
	questionSchema,
	RESULTS_KEY_TTL_SECONDS,
	resultsDoneKey,
	resultsJobSchema,
	resultsSeqKey,
	sessionInstructorRoom,
	type ResponseEntry,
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
	/** The version of the question the session pins (ADR-010); null when it pins none. */
	question(sessionId: string, questionId: string): Promise<StoredQuestion | null>;
	/** Every stored `answer` to the question in that session, unparsed. */
	answers(sessionId: string, questionId: string): Promise<unknown[]>;
	/** Every stored answer to the question in that session with its stored check (ADR-013), both unparsed. */
	entries(sessionId: string, questionId: string): Promise<StoredEntry[]>;
	/** The question's answer groups in that session, on the version the session pins, in position order. */
	groups(sessionId: string, questionId: string): Promise<AnswerGroup[]>;
};

/** A stored answer and its stored check, as the columns hold them. */
export type StoredEntry = { answer: unknown; evaluation: unknown };

export type ResultsCounters = {
	/** The `done` counter, 0 when it does not exist. */
	done(sessionId: string, questionId: string): Promise<number>;
	/** The `seq` counter, 0 when it does not exist. */
	seq(sessionId: string, questionId: string): Promise<number>;
	/** Raises `done` to the version if that is higher, atomically, and refreshes its TTL. */
	markDone(sessionId: string, questionId: string, version: number): Promise<void>;
	/**
	 * After the counters were reset: sets `done` to the version while `seq` is
	 * still below `done`, and otherwise raises it as markDone does;
	 * atomically, refreshing its TTL.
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

/** What a stored check that no longer parses counts as: one that could not give a verdict (ADR-013). */
const UNREADABLE_EVALUATION: AnswerEvaluation = { status: "failed", reason: "rejected" };

/**
 * The stored entries whose answers parse, each with its check: null while
 * not checked, and a failed check when it no longer parses, so the answer
 * shows as "could not check" and never stays checking. Logs how many of
 * each were left out or could not be read, never a value.
 */
function parseEntries(stored: readonly StoredEntry[], log: (message: string) => void): ResponseEntry<Answer>[] {
	const entries: ResponseEntry<Answer>[] = [];
	let unreadableChecks = 0;
	for (const { answer, evaluation } of stored) {
		const parsedAnswer = answerSchema.safeParse(answer);
		if (!parsedAnswer.success) {
			continue;
		}
		if (evaluation === null) {
			entries.push({ answer: parsedAnswer.data, evaluation: null });
			continue;
		}
		const parsedEvaluation = answerEvaluationSchema.safeParse(evaluation);
		if (parsedEvaluation.success) {
			entries.push({ answer: parsedAnswer.data, evaluation: parsedEvaluation.data });
		} else {
			unreadableChecks++;
			entries.push({ answer: parsedAnswer.data, evaluation: UNREADABLE_EVALUATION });
		}
	}
	if (entries.length < stored.length) {
		// The count only: an answer's value is never logged.
		log(`results: left out ${stored.length - entries.length} stored answers that do not parse`);
	}
	if (unreadableChecks > 0) {
		log(`results: counted ${unreadableChecks} stored checks that do not parse as could not check`);
	}
	return entries;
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
		const [stored, storedEntries] = await Promise.all([db.question(sessionId, questionId), db.entries(sessionId, questionId)]);
		const question = stored === null ? undefined : parseQuestion(stored);
		if (question === undefined) {
			// Not marked done: no push covers this answer, and no later job's would either.
			log("results: no such question in the session; job skipped");
			return;
		}
		// After the entries: a check is written after the group it names, so
		// every group a check read here names is found.
		const groups = await db.groups(sessionId, questionId);
		const entries = parseEntries(storedEntries, log);
		emit(sessionInstructorRoom(sessionId), "session:results", {
			sessionId,
			questionId,
			version,
			// The stored checks and groups, never a checker (ADR-013).
			...summariseResponses(question, entries, groups),
		} as QuestionResults);
		if (countersReset) {
			await counters.resetDone(sessionId, questionId, version);
		} else {
			await counters.markDone(sessionId, questionId, version);
		}
	};
}

/** The two reads, through the Drizzle schema the API writes with. */
export function createResultsDatabase(pool: Pool): ResultsDatabase {
	const db = drizzle(pool, { schema });
	return {
		async question(sessionId, questionId) {
			// The pin ties the version to a question of the session's own collection.
			const rows = await db
				.select({ type: questionVersions.type, content: questionVersions.content })
				.from(sessionQuestions)
				.innerJoin(questionVersions, eq(questionVersions.id, sessionQuestions.questionVersionId))
				.where(and(eq(sessionQuestions.sessionId, sessionId), eq(sessionQuestions.questionId, questionId)));
			return rows[0] ?? null;
		},
		async answers(sessionId, questionId) {
			const rows = await db
				.select({ answer: responses.answer })
				.from(responses)
				.where(and(eq(responses.sessionId, sessionId), eq(responses.questionId, questionId)));
			return rows.map((row) => row.answer);
		},
		entries(sessionId, questionId) {
			return db
				.select({ answer: responses.answer, evaluation: responses.evaluation })
				.from(responses)
				.where(and(eq(responses.sessionId, sessionId), eq(responses.questionId, questionId)));
		},
		groups(sessionId, questionId) {
			// The pin ties the groups to the version the session shows.
			return db
				.select({
					id: answerGroups.id,
					position: answerGroups.position,
					canonical: answerGroups.canonical,
					correct: answerGroups.correct,
				})
				.from(answerGroups)
				.innerJoin(
					sessionQuestions,
					and(
						eq(sessionQuestions.sessionId, answerGroups.sessionId),
						eq(sessionQuestions.questionId, answerGroups.questionId),
						eq(sessionQuestions.questionVersionId, answerGroups.questionVersionId),
					),
				)
				.where(and(eq(answerGroups.sessionId, sessionId), eq(answerGroups.questionId, questionId)))
				.orderBy(asc(answerGroups.position));
		},
	};
}

/*
 * Valkey has no "set if greater" command, so raising `done` is a Lua script:
 * Valkey runs a script as one step, so two jobs finishing together cannot both
 * read the old value and leave the lower version written last. Each script
 * takes the counter keys first and then the version and the TTL in seconds,
 * and always refreshes the TTL of `done`.
 */

/** Raises `done` to the version when the version is higher. */
const MARK_DONE_SCRIPT = `
local done = tonumber(redis.call("GET", KEYS[1]) or "0")
if tonumber(ARGV[1]) > done then
	redis.call("SET", KEYS[1], ARGV[1])
end
redis.call("EXPIRE", KEYS[1], ARGV[2])
return 0
`;

/**
 * Sets `done` to the version while `seq` is still below `done` (the counters
 * were reset), and otherwise raises it as MARK_DONE_SCRIPT does.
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

/** The commands ioredis adds for the two scripts; it sends each by its SHA and loads it when Valkey lacks it. */
type ResultsCommands = {
	resultsMarkDone(doneKey: string, version: number, ttlSeconds: number): Promise<unknown>;
	resultsResetDone(doneKey: string, seqKey: string, version: number, ttlSeconds: number): Promise<unknown>;
};

/** The `seq` and `done` counters on Valkey (resultsSeqKey, resultsDoneKey). */
export function createResultsCounters(redis: Redis): ResultsCounters {
	let defined: (Redis & ResultsCommands) | undefined;
	// Defined on the first write rather than here, so creating the counters touches nothing.
	const commands = () => {
		if (defined === undefined) {
			redis.defineCommand("resultsMarkDone", { numberOfKeys: 1, lua: MARK_DONE_SCRIPT });
			redis.defineCommand("resultsResetDone", { numberOfKeys: 2, lua: RESET_DONE_SCRIPT });
			defined = redis as Redis & ResultsCommands;
		}
		return defined;
	};
	const read = async (key: string) => Number((await redis.get(key)) ?? 0);
	return {
		done: (sessionId, questionId) => read(resultsDoneKey(sessionId, questionId)),
		seq: (sessionId, questionId) => read(resultsSeqKey(sessionId, questionId)),
		async markDone(sessionId, questionId, version) {
			await commands().resultsMarkDone(resultsDoneKey(sessionId, questionId), version, RESULTS_KEY_TTL_SECONDS);
		},
		async resetDone(sessionId, questionId, version) {
			await commands().resultsResetDone(
				resultsDoneKey(sessionId, questionId),
				resultsSeqKey(sessionId, questionId),
				version,
				RESULTS_KEY_TTL_SECONDS,
			);
		},
	};
}
