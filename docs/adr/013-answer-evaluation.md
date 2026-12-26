# ADR-013: Answers are checked by the worker and grouped by equivalence

Status: Accepted (2026-11-27), amended 2026-12-10 (F13), 2026-12-11 (ADR-015)

## Decision

This extends ADR-009 and ADR-011 for question types with a checker (ADR-012). Students' maths answers are checked by the worker after they are stored, the result is stored with the answer, and equivalent answers are gathered into groups the instructor sees as results. Tallies and feedback stay pure functions over what is stored, so neither ever waits for a checker.

**Storing a check.** `responses` gains `evaluation`, a nullable jsonb column, and `answer_revision`, an integer `NOT NULL DEFAULT 0`. A null evaluation means the answer has not been checked yet, and it is always null for a type without a checker. A stored evaluation follows `answerEvaluationSchema`: either `evaluated`, with `correct`, the `groupId` it joined (null for "Other") and the LaTeX the checker read back, or `failed`, with a `reason` of `timeout`, `unavailable` or `rejected`. The answer write's upsert (ADR-009) sets `evaluation` to null and increments `answer_revision` in the same statement, so a changed answer loses its old check at once.

**Queuing a check.** Each API question-type module says whether its type is `checked`. After the answer write commits, the API increments `seq` and queues the tally exactly as before (ADR-009), so the answer counts in the results at once, as checking. For a checked type it then adds an evaluate job `{ sessionId, questionId, responseId, revision }` to the `engageed-evaluate` queue, with the job id `evaluateJobId(responseId, revision)` so the same revision is queued once; the names are in `packages/shared/src/evaluate-queue.ts`. If Valkey is down the PUT answers 503, as for the tally; the student's retry stores the answer again with a new revision and queues both again.

**Running a check.** The worker, for each evaluate job:

1. Reads the response with its answer and revision, and the version the session pins (ADR-010). A missing response, or a revision other than the job's, means a newer answer has replaced it: the job ends. A revision that already has a stored evaluation was checked by an earlier attempt whose tally failed: the job skips to step 5, so a retry never overwrites a stored check.
2. Takes the fast path when it can: if another response to the same question in the session has the same answer, as normalised LaTeX (the same but for whitespace, keeping one space where it ends a command before a letter), and an `evaluated` check, it copies that check without calling the checker. Failing one, it copies a `failed/timeout` or `failed/rejected` check of such an answer, which the same LaTeX against the same version would get again, so one participant re-sending an expression that hangs the computer algebra system cannot keep the evaluate slots busy; it never copies `failed/unavailable`, since the checker may be back.
3. Otherwise checks the answer through the facade against the version's references, then groups it (below).
4. Writes the evaluation with `UPDATE … WHERE id = responseId AND answer_revision = revision`. No row updated means a newer answer arrived during the check; the result is dropped.
5. After the write commits, increments `seq` and queues a tally, by ADR-009's rule, so the results move the answer out of checking. ADR-009's argument holds unchanged: the evaluation's write commits before its `INCR`, so a tally at that version reads it.

**Groups.** `answer_groups` holds, per session and question, the groups of equivalent answers: `id`, `session_id`, `question_id`, `question_version_id` (with a composite foreign key to `session_questions`, like `responses`), `position`, the representative `latex` and `correct`, unique on (`session_id`, `question_id`, `position`). The first check for a question in a session seeds the groups with its references, each a correct group, at the first positions. A checked answer is compared, in position order, with the LaTeX of each group whose `correct` is its check's through `equivalent`, and joins the first it is equivalent to; it is never compared with a group of the other verdict, since under a form test (STACK's `FacForm`, say) an equivalent answer can still be wrong and must not count in a correct group. If none, it inserts a group at the next free position with its own LaTeX and its check's `correct`. The insert is optimistic: when two jobs race for a position, one wins on the unique key; the other re-reads the groups, compares with the new ones, and joins or tries the next position. So two equivalent answers checked at the same time end in one group, with no lock held across a checker call. The groups of a question in a session are capped at `MAX_ANSWER_GROUPS` (50), seeds included; an answer equivalent to none once the cap is reached is evaluated with `groupId` null and counts as "Other". Groups belong to the pinned version: a pin moves only while nobody in the session has answered (ADR-010), and there are no groups before the first answer.

**Bounds.** The evaluate worker runs `EVALUATE_CONCURRENCY` jobs at a time (2 by default) and gives each job a time budget across its checker calls, `EVALUATE_JOB_BUDGET_MS` (20 seconds by default), counted from the start of the job. The check itself is bounded only by the facade's time limit per call (`CHECKER_TIMEOUT_MS`), but its time counts towards the budget. Before each comparison while grouping, the worker looks at the budget: once it is spent, grouping stops, no group is started, and the answer keeps its check and counts as "Other". Evaluate jobs have their own queue, so a slow checker never holds up tallies.

**Failures.** None marks an answer incorrect.

- A check that times out is stored as `failed/timeout` at once and not retried: a hung computer algebra system would hang again.
- A checker that is unavailable fails the job, and BullMQ retries it with backoff; when the last attempt fails, the worker stores `failed/unavailable`.
- A checker that rejects the answer gives `failed/rejected` at once.
- A comparison while grouping that times out or is rejected, or is unavailable on the last attempt, keeps the answer's check and counts it as "Other", starting no group. An unavailable checker on an earlier attempt fails the job for a retry, as for a check.
- A stored answer, or the pinned version's content, that no longer parses with its type's schema is stored as `failed/rejected` without calling the checker, under the same revision condition, so it never stays checking.
- Every stored failure is followed by the tally, like a check, and shows as "could not check".
- A Postgres or Valkey failure mid-job fails it and BullMQ retries it. A retry is safe: the write is conditional on the revision, a check already stored for the revision is kept and only its tally queued, a group the failed attempt inserted is found again and joined, and the tally only ever raises `done`.
- A stored evaluation that no longer parses counts as "could not check" in the tally and is logged without its value.

**Results.** The type's pure summariser takes each answer with its evaluation, and the question's groups. Every answer counts in exactly one place: a group's `count`, `otherCount`, `checkingCount` (null evaluation) or `uncheckedCount` (failed). Results carry every group, up to 50, the largest first. The worker's tally and `GET /api/sessions/:sessionId/questions/:questionId/results` both read the evaluations and the groups and never call a checker. The question's `maxGroups` (1 to 50, 10 by default) is how many groups the results panel shows at first; the instructor can change it live in the panel, which is not stored and checks nothing again, and groups beyond it fold into "Other".

**Feedback (ADR-011 amended).** The pure feedbacker takes the student's answer, its evaluation and the groups. The verdict gains `checking`, for an answer whose check is not stored yet. A stored failure gives `ungraded` with `checkFailed: true`, shown as "could not check". Otherwise the verdict is `correct` or `incorrect` from the stored check, and feedback carries the accepted answers, or the teacher answer alone, as LaTeX. While the verdict is `checking`, the student's page polls `GET /api/participants/me/question` every 2 seconds, for up to about 30 seconds. Correctness still never goes on a socket.

**Authoring.** On create and replace, the API checks each accepted or teacher answer through the facade, with a time limit, against itself, so an answer the checker cannot read is refused with 400 and nothing is saved, rather than marking every student wrong. A checker that is unavailable or times out there answers 503. The checker is called only after an owned read finds the collection (with room) or the question (of the same type, not open in a session), so another instructor's save is a 404 and a save the store would refuse gets its 400 or 409, with no checker call; the write is still authorised in its own statement. Besides the student's preview (ADR-014), which never stores or judges an answer, this is the only request path that calls a checker.

**Data.** The columns and the table come from generated migrations; the new columns have defaults, so existing stacks need no reset.

## Why

A computer algebra system can take seconds, and a class answers in a burst. Checking in the worker, after the answer is stored, keeps the acknowledgement immediate and keeps ADR-009's guarantee that an answer never counts after the close. Storing the check with the answer lets the tally and the feedback stay pure reads, which is what lets the results route and `/me/question` answer fast and never fail because a checker is down.

The revision makes stale checks harmless without locks: a check is written only if the answer it checked is still the answer.

Grouping by equivalence, against a short list of groups, is what an instructor wants to see: how many students wrote each different answer, not three hundred strings. Seeding with the accepted answers puts correct answers in the first groups. The fast path skips the checker for the most common case, identical answers. The cap keeps a class of creative answers from making each answer compare with hundreds of groups.

## Alternatives

- Checking in the API before answering the PUT. Rejected: a slow checker would hold a request per student, and a checker outage would stop answers.
- Checking inside the tally job. Rejected: the tally would call the checker for every answer on every tally, and slow tallies would delay every results push.
- Clustering all answers at tally time. Rejected: it compares every answer with every other on each tally, and the groups' order and ids would shift between pushes.
- A lock per question while grouping (an advisory lock or `SELECT … FOR UPDATE`). Rejected: it would be held across checker calls, so one slow check would block every other answer's grouping; the optimistic insert holds nothing.
- Pushing correctness or the verdict on a socket when the check lands. Rejected for the reasons in ADR-011; the student's page polls only while its own answer is checking.
- No cap on groups. Rejected: the cost of grouping grows with the number of groups, and a projector cannot show hundreds anyway.
