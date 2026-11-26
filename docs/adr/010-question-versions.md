# ADR-010: Sessions pin immutable question versions

Status: Accepted (2026-11-22)

## Decision

An instructor teaches the same lecture year on year and edits its questions between runs, so a question stays editable after students have answered it. What students saw and answered is kept in immutable versions.

**The head and its versions.** `questions` stays the editable head: type, position, prompt and content, which the authoring routes and the editor work on as before. `question_versions` holds snapshots: `question_id`, `collection_id`, a `number` (1, 2, … per question, unique with `question_id`), `type`, `prompt`, `content`, `explanation` (ADR-011) and `created_at`. The store has no update path for a version. Editing the head never touches its versions.

**Pinning.** `session_questions` maps (`session_id`, `question_id`) to the `question_version_id` that session shows, unique on the pair. The first time a session opens a question, it pins the question's latest version, or makes a new one when the head has changed since that version was made: its `type`, `prompt`, `content` or `explanation` differ from the version's (content compared as jsonb, so key order does not matter). The explanation was added to versions by ADR-011; `revealOnClose` is not versioned. The comparison is by content, not by `questions.updated_at`, because reordering and deleting another question also bump `updated_at` and must not make a version, and because timestamps taken in two racing transactions need not follow their commit order. Making and pinning happen in one transaction that locks the question row, so two opens racing on the same question make one version.

Reopening a question in the same session keeps its pin if anyone in that session has answered it. If nobody has, and the head differs from the pinned version by the same comparison, the reopen moves the pin to the latest version, made if needed. The pin moves in the same statement that checks for responses, under the session row's lock that answers also take (ADR-009), so an answer racing the reopen either lands on the old version and keeps the pin, or is refused because the question is not open yet. A typo fixed mid-lecture therefore shows on reopen unless students have already answered, in which case it shows from the next session.

**Reads go through the pin.** `sessions.current_question_id` still names the head. The answer write, `GET /api/participants/me/question`, `GET /api/sessions/:sessionId/questions/:questionId/results` and the worker's tally read the pinned version's prompt and content. `responses` gains `question_version_id`, with a composite foreign key to `session_questions`, so an answer can only be for the version its session pins; the uniqueness on (session, question, participant) is unchanged. The results response now also carries `question`, the question as that session showed it, so the instructor sees a past session's results against the prompt and options its students answered, including an option a later edit removed; otherwise the shapes students and instructors receive do not change, and `questionId` and the question's `id` are still the head's id.

**Locks.** A question is locked, for editing and deleting, only while it is on screen in a live session (`inUse`, `QuestionOpenInSessionError`). Having responses no longer locks it.

**Deleting.** A question that has never been pinned is deleted. A pinned one is hidden instead: `questions.deleted_at` is set, it leaves the collection's list, reads and reorder, and a session can no longer open it, but its versions, pins, responses and results stay. Deleting a collection still removes everything under it, as it removes its ended sessions today.

**Not in F10.** A hidden question's past results are kept, but they are reached through session history (Stage 4), not the session page, which lists only the collection's questions.

**Data.** This lands before the pilot, so the migration is generated with NOT NULL columns and existing stacks are reset (`docker compose ... down -v`) rather than backfilled.

## Why

Locking an answered question forever forces an instructor to duplicate it to fix a typo next year, and splits its history. Rewriting it in place would change what past results claim students saw. Immutable versions keep both: the head is free to edit, and every response points at the exact text it answered.

Pinning per session, rather than per open, keeps one session's answers to a question on one version, so its tally never mixes options from two edits. Moving the pin only while nobody in the session has answered gives the instructor the mid-lecture typo fix without that mix.

Versions are made lazily, when a session first shows a question, not on every save. Most saves happen while authoring, and a version nobody saw is noise.

Pinning also replaces the planned "collection snapshot at start": a session's history is the versions it pinned, and questions it never opened need no snapshot.

## Alternatives

A version on every save: simpler to reason about, but authoring makes dozens of versions nobody answered, and pinning still has to find the right one. Snapshotting the whole collection when a session starts: copies questions the session never opens, and an edit during the session could never reach it. Copy-on-write by duplicating the question row: gives the new copy a new id, which breaks results keyed by question id and the order of the collection. Keeping the answered-question lock and relying on duplicate-collection: forces a new collection per year and loses the link between runs.
