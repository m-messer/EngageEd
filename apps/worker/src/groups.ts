import { and, asc, eq, gte, isNotNull, ne } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { CheckedQuestionType, CheckerFacade, CheckerSettingsByType, CheckRequest } from "@engageed/checkers";
import { answerGroups, responses, type schema } from "@engageed/db";
import { type AnswerEvaluation, answerEvaluationSchema } from "@engageed/shared";

/*
 * Answer groups (ADR-013): the pieces of an evaluate job that gather
 * equivalent answers to a question in a session into groups. Nothing here
 * holds a lock: concurrent jobs meet on the unique position of a group, and
 * the one that loses re-reads the groups and carries on.
 */

/** A command name, the whitespace after it and the letter it would run into; or any other whitespace. */
const WHITESPACE = /(\\[A-Za-z]+)\s+(?=[A-Za-z])|\s+/g;

/** The LaTeX with its whitespace removed, but for one space where it ends a command before a letter. */
function normalisedLatex(latex: string): string {
	return latex.replace(WHITESPACE, (_whitespace, command: string | undefined) => (command === undefined ? "" : `${command} `));
}

/** Whether two answers are the same LaTeX but for whitespace, so one's check holds for the other. */
export function sameLatex(first: string, second: string): boolean {
	return normalisedLatex(first) === normalisedLatex(second);
}

type Database = NodePgDatabase<typeof schema>;

/** The response being checked, and the question and session it answers. */
export type AnsweredQuestion = {
	responseId: string;
	sessionId: string;
	questionId: string;
};

/** Whether a stored check is what the same LaTeX against the same version would get again, so it can be copied. */
function reusable(evaluation: AnswerEvaluation): boolean {
	return evaluation.status === "evaluated" || evaluation.reason === "timeout" || evaluation.reason === "rejected";
}

/**
 * The check of another answer to the question in the session whose LaTeX is
 * `latex` but for whitespace, or undefined when there is none. `latexOf`
 * reads a stored answer's LaTeX with its type's schema. An evaluated check
 * is preferred; a timeout or a rejection is copied too, since the same LaTeX
 * would hang or be refused again, but an unavailable checker never is, so
 * that answer is checked again.
 */
export async function identicalEvaluation(
	database: Database,
	{ responseId, sessionId, questionId }: AnsweredQuestion,
	latex: string,
	latexOf: (answer: unknown) => string | undefined,
): Promise<AnswerEvaluation | undefined> {
	const checked = await database
		.select({ answer: responses.answer, evaluation: responses.evaluation })
		.from(responses)
		.where(
			and(
				eq(responses.sessionId, sessionId),
				eq(responses.questionId, questionId),
				ne(responses.id, responseId),
				isNotNull(responses.evaluation),
			),
		);
	let failure: AnswerEvaluation | undefined;
	for (const other of checked) {
		const evaluation = answerEvaluationSchema.safeParse(other.evaluation);
		if (!evaluation.success || !reusable(evaluation.data)) {
			continue;
		}
		const otherLatex = latexOf(other.answer);
		if (otherLatex === undefined || !sameLatex(otherLatex, latex)) {
			continue;
		}
		if (evaluation.data.status === "evaluated") {
			return evaluation.data;
		}
		failure ??= evaluation.data;
	}
	return failure;
}

/** Where a question's groups in a session belong: the session, its collection and the version it pins. */
export type GroupScope = {
	sessionId: string;
	collectionId: string;
	questionId: string;
	questionVersionId: string;
};

export type GroupingDeps = {
	database: Database;
	facade: CheckerFacade;
	/** The most groups the question has in the session, seeds included. */
	maxAnswerGroups: number;
	/** Whether the job's time budget is spent, which stops grouping before the next comparison. */
	budgetSpent: () => boolean;
};

/**
 * The id of the group a checked answer belongs to, or null for "Other".
 * Seeds the question's groups with the request's references, as correct
 * groups, when it has none in the session. Then compares the answer with
 * each group whose `correct` is its own, in position order, through the
 * facade and joins the first it is equivalent to; failing that, starts a group at the next position with the
 * answer's LaTeX and `correct`, unless the groups are at the cap. Null, too,
 * when the budget is spent before a comparison, starting no group. Rejects
 * with the facade's error when a comparison fails, and with Postgres's.
 */
export async function groupAnswer<Type extends CheckedQuestionType>(
	{ database, facade, maxAnswerGroups, budgetSpent }: GroupingDeps,
	scope: GroupScope,
	type: Type,
	request: CheckRequest<CheckerSettingsByType[Type]>,
	correct: boolean,
): Promise<string | null> {
	const ofQuestion = and(eq(answerGroups.sessionId, scope.sessionId), eq(answerGroups.questionId, scope.questionId));
	const groupsFrom = (position: number) =>
		database
			.select({
				id: answerGroups.id,
				position: answerGroups.position,
				latex: answerGroups.latex,
				correct: answerGroups.correct,
			})
			.from(answerGroups)
			.where(and(ofQuestion, gte(answerGroups.position, position)))
			.orderBy(asc(answerGroups.position));

	let groups = await groupsFrom(0);
	const seeds = request.references.slice(0, maxAnswerGroups);
	if (groups.length === 0 && seeds.length > 0) {
		// A job seeding at the same time inserts the same rows, so only one set is kept.
		await database
			.insert(answerGroups)
			.values(seeds.map((latex, position) => ({ ...scope, position, latex, correct: true })))
			.onConflictDoNothing();
		groups = await groupsFrom(0);
	}

	let compared = 0;
	let nextPosition = 0;
	// Each pass either returns or adds the group that took its position, so the next position rises on every pass until the cap ends the loop.
	while (nextPosition < maxAnswerGroups) {
		for (; compared < groups.length; compared++) {
			const group = groups[compared];
			if (group.correct !== correct) {
				// An answer counts only in a group with its own verdict, whatever it is equivalent to.
				continue;
			}
			if (budgetSpent()) {
				return null;
			}
			if (await facade.equivalent(type, request.response, group.latex, request.settings)) {
				return group.id;
			}
		}
		nextPosition = groups.length === 0 ? 0 : groups[groups.length - 1].position + 1;
		if (nextPosition >= maxAnswerGroups) {
			break;
		}
		const [started] = await database
			.insert(answerGroups)
			.values({ ...scope, position: nextPosition, latex: request.response, correct })
			.onConflictDoNothing()
			.returning({ id: answerGroups.id });
		if (started !== undefined) {
			return started.id;
		}
		// Another job took the position: compare with what it and any others started.
		groups = groups.concat(await groupsFrom(nextPosition));
	}
	return null;
}
