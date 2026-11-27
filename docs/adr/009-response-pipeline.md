# ADR-009: Answers are stored at once; results are tallied by the worker and versioned

Status: Accepted (2026-11-20), amended 2026-11-27 (ADR-013)

## Decision

This extends ADR-003. Storing an answer is synchronous and done by the API. Tallying the answers and pushing the results is queued and done by the worker.

**The write.** `PUT /api/participants/me/response` runs one transaction. It selects the session row `FOR SHARE` where the session is `live`, its `current_question_id` is the answer's question and the token's participant belongs to it, and reads the question's content in the same statement. No row means the question is closed: 409 `QUESTION_CLOSED`, and nothing is stored. The answer is then validated by the question type's API hook (400 if it does not fit the question) and upserted on `(session_id, question_id, participant_id)`, setting `answer` and `updated_at`. One participant has one answer per question; a second PUT replaces it.

Opening another question, closing it and ending the session all UPDATE the session row, which conflicts with `FOR SHARE`. An answer that races a close therefore commits before the close or reads the closed row after it and is refused; it is never stored after the close. An open question cannot be edited (`QuestionOpenInSessionError`), so the content the answer was validated against is still the question's content when it is stored. Since ADR-010 the answer is validated against, and stores the id of, the version the session pins for the question, read in a statement after the lock so it sees any pin a reopen it waited for has moved; the tally reads that version too.

**The aggregate.** After the commit, the API runs `INCR engageed:results:{sessionId}:{questionId}:seq`, which gives `n`, and adds a BullMQ job `{ sessionId, questionId, seq: n }` to the `engageed-results` queue with a short delay (`RESULTS_BATCH_MS`, 150 ms by default), so a burst of answers is tallied a few times rather than once per answer. The names, and the 24-hour TTL of both counters, are in `packages/shared/src/results-queue.ts`.

The worker, for each job:

1. Reads `done`. If `done >= n`, an earlier tally already covered this answer, and the job is skipped.
2. Reads `seq` into `v`, **before** reading Postgres.
3. Reads the question and its answers in that session, and tallies them with the type's pure summariser from `@engageed/shared` (`summariseResponses`).
4. Emits `session:results` with `version: v` to the instructor room `session:<id>:instructor`.
5. Sets `done = max(done, v)` atomically (a small Lua script).

**Why this loses nothing without clocks.** An answer's `INCR` happens after its transaction commits, and step 2 happens before step 3's read. So every answer whose `seq` is at most `v` committed before the worker read Postgres, and the tally includes it. A job is skipped only when `done >= n`, which means a tally with version at least `n` was pushed and so included answer `n`. Every answer is therefore covered by some push. Neither step relies on time or on the order jobs run in.

A tally may also include answers committed after its `v` was read; it is never short of any answer up to `v`. Two tallies running at once (worker concurrency above 1, or several workers) can push in either order, so `version` alone orders them: a client keeps, per question, the results with the highest `version` and drops a lower one, including the results of `GET /api/sessions/:sessionId/questions/:questionId/results`, which reads the version before the answers by the same rule. Equal versions carry counts at least as complete as that version requires, so either may be kept.

**The push.** The worker has no Socket.IO server. It emits through `@socket.io/redis-emitter` on the same Valkey pub/sub channel as the API's Redis adapter, so every API replica delivers the event to its own sockets in the instructor room. It does not go through `realtime.toInstructors`, which is in-process. The room names come from `sessionRoom` and `sessionInstructorRoom` in `@engageed/shared`, so the API and the worker agree on them. Students never receive `session:results`: only `session:watch`, after its ownership check, joins the instructor room.

**Checked types (ADR-013).** For a question type with a checker, the upsert also clears the answer's stored check and bumps its revision, and the API queues an evaluate job after the tally. The worker checks the answer, writes the check while the revision still matches, then increments `seq` and queues a tally like the API does, so the argument above covers checks too. The tally reads each answer's stored check and the question's answer groups and never calls a checker.

**Outages.** If Valkey is down when the API increments `seq` or adds the job, the PUT answers 503. The answer is already stored; the student's retry is an idempotent upsert and queues the tally again. If the worker's tally fails (Postgres or Valkey blips mid-job), BullMQ retries it up to 5 times with exponential backoff from 500ms; the processor re-reads `seq` and Postgres and only raises `done`, so a retry is safe, and the last answer of a burst is not left uncounted for want of a later job. A stored answer that no longer parses is left out of the tally and logged without its value.

## Why

Students need to know at once that their answer counted, and an answer must never count after the instructor closed the question. Only a synchronous write under the session row's lock gives both: the acknowledgement means the row is committed, and the lock orders it against the close.

The worker does not take the write. If the API acknowledged an answer and left the insert to a job, the instructor could close the question between the acknowledgement and the insert. The worker would then have to store an answer to a closed question or drop one the student was told was sent. Writing in the API also keeps validation, rate limiting and authorisation in one place.

The tally is the expensive part under a burst (300 phones answering in a few seconds), and it is the part that can be late by a few hundred milliseconds. Queuing it, with the seq/done counters, turns N answers into a handful of reads of Postgres while still guaranteeing the last push counts every answer. Versions from a Valkey counter order the pushes without trusting any clock, across replicas and workers.

## Alternatives

Tallying in the API after each write and emitting through the adapter: one read of every answer per answer, which is quadratic in a burst, and the replicas' pushes would still need ordering. A running counter per option updated in the write transaction: cheap to read, but a changed answer must decrement the old options, every new question type needs its own incremental tally, and a mistake drifts silently; recounting from the rows is self-correcting. A timestamp instead of `seq` as the version: clocks on different machines disagree, and two answers in the same millisecond would tie.

## Known limitation

The versions live only in Valkey. If the counters are lost or go back (they expire 24 hours after the question's last answer, a flush deletes them, and a crash restores an older snapshot; a clean restart saves first), `seq` starts again lower than versions already pushed. The worker treats `seq` below `done` as reset counters and tallies rather than skipping, but an instructor page still holding a higher version drops the lower ones until it reloads. This is left to Stage 4's reconnect and resume, together with replaying missed state.
