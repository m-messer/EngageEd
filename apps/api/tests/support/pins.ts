/*
 * F10 "question versions" (ADR-010): every response names the version its
 * session pins for the question. Tests that store a response directly,
 * rather than through PUT /api/participants/me/response, use this statement:
 * it pins the question's head to the session as a new version when the
 * session pins none yet, as the first open would, and stores the response on
 * the session's pin. A question of another collection is never pinned: its
 * new version is named instead, so the response's own keys refuse it.
 *
 * Parameters, in the order the older statements took them: $1 the session,
 * $2 its collection, $3 the participant, $4 the question, $5 the answer as
 * JSON text. Append "returning id" to get the response's id back.
 */
export const INSERT_PINNED_RESPONSE = `
	with existing as (
		select question_version_id from session_questions where session_id = $1 and question_id = $4
	), made as (
		insert into question_versions (question_id, collection_id, number, type, prompt, content)
		select questions.id, questions.collection_id,
			coalesce((select max(number) from question_versions where question_id = questions.id), 0) + 1,
			questions.type, questions.prompt, questions.content
		from questions
		where questions.id = $4 and not exists (select 1 from existing)
		returning id, collection_id
	), pinned as (
		insert into session_questions (session_id, collection_id, question_id, question_version_id)
		select $1, made.collection_id, $4, made.id from made
		where exists (select 1 from sessions where sessions.id = $1 and sessions.collection_id = made.collection_id)
		returning question_version_id
	)
	insert into responses (session_id, collection_id, participant_id, question_id, question_version_id, answer)
	values ($1, $2, $3, $4, coalesce((select question_version_id from pinned), (select question_version_id from existing), (select id from made)), $5)`;

/**
 * Pins the question's head to the session as the question's next version,
 * as the session's first open of it would. For tests that open a question by
 * writing sessions.current_question_id directly. Parameters: $1 the session,
 * $2 the question.
 */
export const PIN_HEAD = `
	with made as (
		insert into question_versions (question_id, collection_id, number, type, prompt, content)
		select questions.id, questions.collection_id,
			coalesce((select max(number) from question_versions where question_id = questions.id), 0) + 1,
			questions.type, questions.prompt, questions.content
		from questions
		where questions.id = $2
		returning id, collection_id
	)
	insert into session_questions (session_id, collection_id, question_id, question_version_id)
	select $1, made.collection_id, $2, made.id from made`;
