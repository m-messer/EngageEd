# ADR-011: Closed questions stay on screen and reveal feedback

Status: Accepted (2026-11-26), amended 2026-11-27 (ADR-013)

## Decision

Students learn more from a question when they find out how they did, so closing a question no longer sends them back to the waiting screen, and the instructor can reveal the answer.

**Phase.** The question on students' screens is either open or closed. `sessions.current_question_id` keeps naming it in both phases; two booleans beside it, `question_closed` and `answer_revealed`, both `NOT NULL DEFAULT false`, say where it is. Checks keep them honest: a question can be closed only while one is on screen, and its answer revealed only while it is closed. The contract derives `questionPhase: "open" | "closed" | null` from them, null exactly when no question is on screen, and carries `answerRevealed`.

**Moves.** `PUT /api/sessions/:sessionId/current-question` with a question id puts it on screen open and not revealed, as before; reopening a closed question keeps its answers and follows ADR-010's pin rule. With null it clears the screen. `POST /api/sessions/:sessionId/close-question` closes the open question and keeps it on screen. `PUT /api/sessions/:sessionId/answer-revealed` reveals or hides the answer of the closed question. Both name the question they mean, and answer 409 unless it is the one on screen: a stale page, whose socket dropped while another tab moved on, must not close another question or reveal its answers. Ending a session clears the screen and both flags. Every move answers with the session and pushes `session:state`.

**Reveal on close.** Each question has `revealOnClose`, off by default. Closing a question reveals its answer at once when it is set; the instructor can reveal or hide it live either way. It is read from the question's head when the question closes. It is a setting for running the question, not something students see, so it is not part of a version (ADR-010) and toggling it never makes one; the head cannot change under the close because a question is locked while it is on screen.

**Explanation.** Each question has an optional Markdown `explanation`, up to 2000 characters, shown to students only on reveal and rendered by `RichText`. Students read it, so it is versioned with the prompt and content: it is copied into `question_versions`, and a head whose explanation differs from its latest version's counts as changed (ADR-010).

**Answers.** A closed question takes no answers: `PUT /api/participants/me/response` answers 409 `QUESTION_CLOSED`. The answer write already holds the session row `FOR SHARE` and checks the question is the one on screen (ADR-009); it also checks the question is not closed, so a close racing an answer either waits for the answer to commit, and the answer counts, or commits first, and the answer is refused.

**Feedback.** Each question type has a feedback schema and a pure feedbacker beside its summariser: given the version's content and one student's answer (or none), it gives a verdict and what the type shows of the right answer (MCQ: the ids of the correct options). The verdict is shared by every type: `correct`, `partlyCorrect`, `incorrect`, `unanswered` for a student who sent nothing, and `ungraded` for an answer to a question without a right answer, such as an MCQ poll. A type with a checker (ADR-012, ADR-013) gives its feedbacker the answer's stored check and the question's answer groups too: its verdict is `checking` until the check is stored, and `ungraded` with `checkFailed` when the check failed; the student's page polls `GET /api/participants/me/question` while it is `checking`. An MCQ that allows one option is correct when the chosen option is correct. One that allows several is correct only for exactly the correct set, partly correct when the answer includes at least one correct option but is not exactly the set, and incorrect otherwise.

**Who sees correctness.** `session:state` and the shared room carry only `questionPhase` and `answerRevealed`, never which answer is right. A student gets feedback only from `GET /api/participants/me/question`, which is scoped to their participant token and returns `feedback` only while the question on screen is closed and revealed, computed from the version the session pinned. A student's page refetches it when the phase or the reveal changes. The instructor's session page is unchanged apart from the controls; marking the correct options on the class results is left to the Stage 4 presenter view.

**Data.** The columns are added by generated migrations with defaults, so existing stacks need no reset: questions get an empty explanation and no reveal on close, and a live session's question on screen is open.

## Why

Keeping the question on screen gives students something to read while the instructor discusses it, and gives feedback a place to appear. Making reveal an explicit, reversible step lets the instructor show the class results first, or never reveal a poll or a question they want to reuse. A per-question default covers the instructor who always wants to reveal.

Booleans with defaults, rather than a nullable phase column, let drizzle-kit generate a migration that applies to existing rows; a phase that must be "open" whenever a question is on screen would need a hand-written backfill, which the migration rules forbid.

Computing feedback on request, per participant, keeps correctness out of the shared room, so a student cannot read the answer from the socket before reveal, and a student who joins or reloads after reveal gets it like everyone else.

## Alternatives

Sending correctness in `session:state` on reveal: one push instead of a refetch per student, but the room is shared, the data would sit in every client before the shell decided to show it, and a hide could not take it back. Closing back to the waiting screen with feedback as a toast: loses the question the feedback is about. Revealing automatically on close for every question: removes the instructor's control over polls and over pacing the discussion. A phase enum column with a check against `current_question_id`: clearer in the table, but it needs a backfill.
