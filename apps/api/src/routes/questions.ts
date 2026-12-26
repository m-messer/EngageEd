import { Router } from "express";
import type { Request } from "express";
import type { CheckerFacade } from "@engageed/checkers";
import { QuestionContentError } from "@engageed/plugin-sdk";
import {
	MAX_QUESTIONS_PER_COLLECTION,
	type QuestionEnvelopeResponse,
	type QuestionInputEnvelope,
	questionInputEnvelopeSchema,
	type QuestionListEnvelopeResponse,
	reorderQuestionsRequestSchema,
} from "@engageed/shared";
import { instructorHandler } from "../middleware/auth";
import { ApiError } from "../middleware/errors";
import { parseBody } from "../middleware/validation";
import { installedRegistry, type ServerRegistry } from "../registry";
import {
	parseQuestionInput,
	QuestionLimitError,
	QuestionOpenInSessionError,
	QuestionsChangedError,
	QuestionTypeChangeError,
	type QuestionStore,
} from "../services/questions";
import { checkReferencesOnCreate, checkReferencesOnReplace } from "../services/reference-checks";
import { collectionIdParam, toCollectionApiError } from "./collections";

export const QUESTION_NOT_FOUND = "Question not found.";
export const QUESTION_LIMIT_REACHED = `A collection can have at most ${MAX_QUESTIONS_PER_COLLECTION} questions.`;
export const QUESTION_TYPE_CHANGED = "A question's type cannot be changed.";
export const QUESTION_OPEN_NO_EDIT = "This question is open in a session and can no longer be changed.";
export const QUESTION_OPEN_NO_DELETE = "This question is open in a session and cannot be deleted.";
export const QUESTIONS_CHANGED = "The questions have changed. Reload and try again.";

type CollectionParams = { collectionId: string };
type QuestionParams = { collectionId: string; questionId: string };

/** The one 404 for a question that does not exist, is not in that collection, or is not the caller's. */
function questionNotFound(): ApiError {
	return new ApiError(404, QUESTION_NOT_FOUND);
}

/**
 * Both ids of a question route, or the question 404 if either cannot be a
 * UUID: on these routes an unknown collection is an unknown question.
 */
function questionParams(params: QuestionParams): { collectionId: string; questionId: string } {
	try {
		return { collectionId: collectionIdParam(params.collectionId), questionId: collectionIdParam(params.questionId) };
	} catch {
		throw questionNotFound();
	}
}

/** Maps the question store's refusals (and the collection 404) to responses. */
function toQuestionApiError(error: unknown, operation: "create" | "update" | "delete" | "reorder"): unknown {
	if (error instanceof QuestionLimitError) {
		return new ApiError(409, QUESTION_LIMIT_REACHED);
	}
	if (error instanceof QuestionTypeChangeError) {
		return new ApiError(400, QUESTION_TYPE_CHANGED);
	}
	if (error instanceof QuestionContentError) {
		return new ApiError(400, error.message);
	}
	if (error instanceof QuestionOpenInSessionError) {
		return new ApiError(409, operation === "delete" ? QUESTION_OPEN_NO_DELETE : QUESTION_OPEN_NO_EDIT);
	}
	if (error instanceof QuestionsChangedError) {
		return new ApiError(409, QUESTIONS_CHANGED);
	}
	return toCollectionApiError(error);
}

/**
 * A create or replace body: the shared envelope, then the content parsed by
 * its type's plugin (ADR-015), or the 400 with the first message.
 */
function questionInputOf(registry: ServerRegistry, req: Request): QuestionInputEnvelope {
	const envelope = parseBody(questionInputEnvelopeSchema, req);
	try {
		return parseQuestionInput(registry, envelope);
	} catch (error) {
		if (error instanceof QuestionContentError) {
			throw new ApiError(400, error.message);
		}
		throw error;
	}
}

export type QuestionsRouterOptions = {
	questions: QuestionStore;
	/** The installed plugins; the registry of the bundled `PLUGINS` when left out. */
	registry?: ServerRegistry;
	/**
	 * The checker facade a save of a checked type reads its accepted answers
	 * through (ADR-013, "Authoring"). Without it, such a save answers 503.
	 */
	checkers?: CheckerFacade;
};

/**
 * `/api/collections/:collectionId/questions`: the questions of one of the
 * signed-in instructor's collections. See @engageed/shared's questions/.
 * `createApp` puts every route behind the sign-in and the JSON Content-Type
 * check; each passes the instructor's id and both ids from the URL to the
 * store, which matches a question only in that collection of that owner.
 * Nothing here names a question type: a body's content is parsed by its
 * type's plugin from the registry (ADR-015), and a create or replace of a
 * checked type has the checker read its accepted answers before anything is
 * written, but only after an owned read finds nothing the store would
 * refuse, through `checkReferencesOnCreate` and `checkReferencesOnReplace`,
 * which ask the type's plugin.
 */
export function createQuestionsRouter({ questions, registry = installedRegistry(), checkers }: QuestionsRouterOptions): Router {
	const router = Router({ mergeParams: true });

	router.use((_req, res, next) => {
		res.set("Cache-Control", "no-store");
		next();
	});

	router.get(
		"/",
		instructorHandler<CollectionParams>(async (req, res) => {
			const collectionId = collectionIdParam(req.params.collectionId);
			let list;
			try {
				list = await questions.list(req.instructor.id, collectionId);
			} catch (error) {
				throw toCollectionApiError(error);
			}
			res.status(200).json({ questions: list } satisfies QuestionListEnvelopeResponse);
		}),
	);

	router.post(
		"/",
		instructorHandler<CollectionParams>(async (req, res) => {
			const collectionId = collectionIdParam(req.params.collectionId);
			const input = questionInputOf(registry, req);
			let question;
			try {
				await checkReferencesOnCreate(registry, questions, checkers, req.instructor.id, collectionId, input);
				question = await questions.create(req.instructor.id, collectionId, input);
			} catch (error) {
				throw toQuestionApiError(error, "create");
			}
			res.status(201).json({ question } satisfies QuestionEnvelopeResponse);
		}),
	);

	// Before "/:questionId", so "order" is never taken for a question id (a
	// question id must be a UUID anyway, so GET or DELETE of "order" is a 404).
	router.put(
		"/order",
		instructorHandler<CollectionParams>(async (req, res) => {
			const collectionId = collectionIdParam(req.params.collectionId);
			const { questionIds } = parseBody(reorderQuestionsRequestSchema, req);
			let list;
			try {
				list = await questions.reorder(req.instructor.id, collectionId, questionIds);
			} catch (error) {
				throw toQuestionApiError(error, "reorder");
			}
			res.status(200).json({ questions: list } satisfies QuestionListEnvelopeResponse);
		}),
	);

	router.get(
		"/:questionId",
		instructorHandler<QuestionParams>(async (req, res) => {
			const { collectionId, questionId } = questionParams(req.params);
			const question = await questions.get(req.instructor.id, collectionId, questionId);
			if (!question) {
				throw questionNotFound();
			}
			res.status(200).json({ question } satisfies QuestionEnvelopeResponse);
		}),
	);

	router.put(
		"/:questionId",
		instructorHandler<QuestionParams>(async (req, res) => {
			// The ids first: an unknown question is a 404 whatever the body says.
			const { collectionId, questionId } = questionParams(req.params);
			const input = questionInputOf(registry, req);
			let question;
			try {
				const found = await checkReferencesOnReplace(registry, questions, checkers, req.instructor.id, collectionId, questionId, input);
				question = found ? await questions.update(req.instructor.id, collectionId, questionId, input) : undefined;
			} catch (error) {
				throw toQuestionApiError(error, "update");
			}
			if (!question) {
				throw questionNotFound();
			}
			res.status(200).json({ question } satisfies QuestionEnvelopeResponse);
		}),
	);

	router.delete(
		"/:questionId",
		instructorHandler<QuestionParams>(async (req, res) => {
			const { collectionId, questionId } = questionParams(req.params);
			let deleted: boolean;
			try {
				deleted = await questions.delete(req.instructor.id, collectionId, questionId);
			} catch (error) {
				throw toQuestionApiError(error, "delete");
			}
			if (!deleted) {
				throw questionNotFound();
			}
			res.status(204).end();
		}),
	);

	return router;
}
