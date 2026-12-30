import { randomUUID } from "node:crypto";
import request from "supertest";
import type { Express } from "express";
import type { CheckerFacade } from "@engageed/checkers";
import type { McqQuestionInput } from "@engageed/plugin-mcq";
import {
	MAX_QUESTIONS_PER_COLLECTION,
	questionResponseSchema,
	type QuestionEnvelope as Question,
	type QuestionEnvelope,
	type QuestionInputEnvelope,
} from "@engageed/shared";
import { installedRegistry } from "../../src/registry";
import { createCollectionsRouter } from "../../src/routes/collections";
import { createQuestionsRouter } from "../../src/routes/questions";
import { CollectionNotFoundError, type CollectionStore } from "../../src/services/collections";
import {
	QuestionLimitError,
	QuestionOpenInSessionError,
	QuestionsChangedError,
	QuestionTypeChangeError,
	toQuestion,
	type QuestionStore,
} from "../../src/services/questions";
import type { TestAppOptions } from "./auth";
import { createTestApp } from "./auth";
import { createMemoryCollectionStore, type SignedInInstructor } from "./collections";

type MemoryCollections = ReturnType<typeof createMemoryCollectionStore>;

/** The content to store for `input`, from its type's plugin in the bundled registry, as the Postgres store makes it. */
function toStoredContent(input: QuestionInputEnvelope, previous: QuestionEnvelope | undefined): unknown {
	const plugin = installedRegistry().plugin(input.type);
	if (plugin === undefined) {
		throw new Error(`no installed plugin has the type ${input.type}`);
	}
	return plugin.server.toStoredContent(input.content, previous?.content);
}

type StoredQuestion = {
	id: string;
	collectionId: string;
	type: string;
	position: number;
	prompt: string;
	content: unknown;
	explanation: string;
	revealOnClose: boolean;
	createdAt: number;
	updatedAt: number;
};

/**
 * Questions in a Map with the Postgres store's semantics: a question is found
 * only through its own collection and only for that collection's owner;
 * contiguous positions; the cap; option ids from the real plugins; stored content validated on the way out with the real
 * `toQuestion`; edits and deletes refused while `openInSession` marks the
 * question, and `addResponse` only reported as `hasResponses` (ADR-010); the
 * collection's `updatedAt` bumped on every successful write. A delete always
 * removes the row: hiding a pinned question needs the versions only the
 * Postgres store has. It checks in JavaScript, so the live tests are what
 * prove the SQL.
 */
export function createMemoryQuestionStore(collections: MemoryCollections, now: () => number = Date.now) {
	const rows = new Map<string, StoredQuestion>();
	const answered = new Set<string>();
	const open = new Set<string>();

	const ownsCollection = (ownerId: string, collectionId: string) =>
		collections.all().some((row) => row.id === collectionId.toLowerCase() && row.ownerId === ownerId);
	const inCollection = (collectionId: string) =>
		[...rows.values()].filter((row) => row.collectionId === collectionId.toLowerCase()).sort((a, b) => a.position - b.position);
	const find = (ownerId: string, collectionId: string, questionId: string) => {
		const row = rows.get(questionId.toLowerCase());
		return row && row.collectionId === collectionId.toLowerCase() && ownsCollection(ownerId, collectionId) ? row : undefined;
	};
	const out = (row: StoredQuestion): QuestionEnvelope =>
		toQuestion({
			...row,
			hasResponses: answered.has(row.id),
			inUse: open.has(row.id),
			createdAt: new Date(row.createdAt),
			updatedAt: new Date(row.updatedAt),
		});

	const store: QuestionStore & {
		all(): StoredQuestion[];
		addResponse(questionId: string): void;
		openInSession(questionId: string): void;
		/** Puts a row straight in, as a corrupt or future-type row would be. */
		insertRaw(row: Partial<StoredQuestion> & { collectionId: string; content: unknown }): StoredQuestion;
	} = {
		async list(ownerId, collectionId) {
			if (!ownsCollection(ownerId, collectionId)) {
				throw new CollectionNotFoundError();
			}
			return inCollection(collectionId).map(out);
		},
		async create(ownerId, collectionId, input) {
			if (!ownsCollection(ownerId, collectionId)) {
				throw new CollectionNotFoundError();
			}
			const existing = inCollection(collectionId);
			if (existing.length >= MAX_QUESTIONS_PER_COLLECTION) {
				throw new QuestionLimitError();
			}
			const at = now();
			const row: StoredQuestion = {
				id: randomUUID(),
				collectionId: collectionId.toLowerCase(),
				type: input.type,
				position: existing.length,
				prompt: input.prompt,
				content: toStoredContent(input, undefined),
				explanation: input.explanation ?? "",
				revealOnClose: input.revealOnClose ?? false,
				createdAt: at,
				updatedAt: at,
			};
			const question = out(row);
			rows.set(row.id, row);
			collections.touch(collectionId);
			return question;
		},
		async get(ownerId, collectionId, questionId) {
			const row = find(ownerId, collectionId, questionId);
			return row && out(row);
		},
		async update(ownerId, collectionId, questionId, input) {
			const row = find(ownerId, collectionId, questionId);
			if (!row) {
				return undefined;
			}
			const previous = out(row);
			if (previous.type !== input.type) {
				throw new QuestionTypeChangeError();
			}
			if (open.has(row.id)) {
				throw new QuestionOpenInSessionError();
			}
			const next = {
				...row,
				prompt: input.prompt,
				content: toStoredContent(input, previous),
				explanation: input.explanation ?? "",
				revealOnClose: input.revealOnClose ?? false,
				updatedAt: Math.max(now(), row.updatedAt + 1),
			};
			const question = out(next);
			rows.set(row.id, next);
			collections.touch(collectionId);
			return question;
		},
		async delete(ownerId, collectionId, questionId) {
			const row = find(ownerId, collectionId, questionId);
			if (!row) {
				return false;
			}
			if (open.has(row.id)) {
				throw new QuestionOpenInSessionError();
			}
			rows.delete(row.id);
			for (const later of inCollection(collectionId)) {
				if (later.position > row.position) {
					later.position -= 1;
					later.updatedAt = Math.max(now(), later.updatedAt + 1);
				}
			}
			collections.touch(collectionId);
			return true;
		},
		async reorder(ownerId, collectionId, questionIds) {
			if (!ownsCollection(ownerId, collectionId)) {
				throw new CollectionNotFoundError();
			}
			const current = new Set(inCollection(collectionId).map(({ id }) => id));
			const wanted = questionIds.map((id) => id.toLowerCase());
			if (wanted.length !== current.size || new Set(wanted).size !== wanted.length || !wanted.every((id) => current.has(id))) {
				throw new QuestionsChangedError();
			}
			wanted.forEach((id, position) => {
				const row = rows.get(id);
				if (row && row.position !== position) {
					row.position = position;
					row.updatedAt = Math.max(now(), row.updatedAt + 1);
				}
			});
			collections.touch(collectionId);
			return inCollection(collectionId).map(out);
		},
		all: () => [...rows.values()].map((row) => ({ ...row })),
		addResponse: (questionId) => {
			answered.add(questionId);
		},
		openInSession: (questionId) => {
			open.add(questionId);
		},
		insertRaw: (partial) => {
			const at = now();
			const row: StoredQuestion = {
				id: randomUUID(),
				type: "io.github.m-messer.engageed.mcq",
				position: inCollection(partial.collectionId).length,
				prompt: "Raw",
				explanation: "",
				revealOnClose: false,
				createdAt: at,
				updatedAt: at,
				...partial,
			};
			rows.set(row.id, row);
			return row;
		},
	};
	return store;
}

/** A question store whose every method fails: for apps whose question routes are never reached. */
export const unusedQuestions: QuestionStore = {
	list: () => Promise.reject(new Error("unused")),
	create: () => Promise.reject(new Error("unused")),
	get: () => Promise.reject(new Error("unused")),
	update: () => Promise.reject(new Error("unused")),
	delete: () => Promise.reject(new Error("unused")),
	reorder: () => Promise.reject(new Error("unused")),
};

/**
 * The options `createQuestionsRouter` is given. F12 slice 6
 * (maths-expression-api) adds `checkers`, the API's checker facade, through
 * which a save checks that the checker can read each accepted answer
 * (ADR-013, "Authoring"); it is passed only when a test gives one.
 */
export function questionsRouterOptions(questions: QuestionStore, checkers?: CheckerFacade): Parameters<typeof createQuestionsRouter>[0] {
	const options = checkers === undefined ? { questions } : { questions, checkers };
	return options;
}

/**
 * The real app with the collections and questions routers over the given
 * stores (in memory by default), and the checker facade when given.
 */
export function createQuestionsTestApp(
	options: TestAppOptions & {
		collections?: CollectionStore;
		questions?: QuestionStore;
		now?: () => number;
		checkers?: CheckerFacade;
	} = {},
) {
	const collections = createMemoryCollectionStore(options.now);
	const questions = createMemoryQuestionStore(collections, options.now);
	const test = createTestApp({
		...options,
		routers: [
			{ path: "/api/collections", router: createCollectionsRouter({ collections: options.collections ?? collections }) },
			{
				path: "/api/collections/:collectionId/questions",
				router: createQuestionsRouter(questionsRouterOptions(options.questions ?? questions, options.checkers)),
			},
		],
	});
	return { ...test, collections, questions };
}

/** An MCQ request body with `count` options, the first one correct. */
export function mcqInput(prompt = "Which is a vector?", count = 2): McqQuestionInput {
	return {
		type: "io.github.m-messer.engageed.mcq",
		prompt,
		content: {
			options: Array.from({ length: count }, (_, index) => ({ text: `Option ${index + 1}`, correct: index === 0 })),
		},
	};
}

/** A maths expression request body (F12) accepting `acceptedAnswers`, with any extra fields or content. */
export function mathsExpressionInput(
	prompt = "Simplify 2(x+1).",
	acceptedAnswers: string[] = ["2x+2"],
	{ content = {}, ...extra }: { content?: object; explanation?: unknown; revealOnClose?: unknown } = {},
) {
	return { type: "io.github.m-messer.engageed.maths-expression", prompt, content: { acceptedAnswers, ...content }, ...extra };
}

/** A short answer request body (F16) accepting `acceptedAnswers`, with any extra fields or content. */
export function shortAnswerInput(
	prompt = "What is the capital of France?",
	acceptedAnswers: string[] = ["Paris"],
	{ content = {}, ...extra }: { content?: object; explanation?: unknown; revealOnClose?: unknown } = {},
) {
	return { type: "io.github.m-messer.engageed.short-answer", prompt, content: { acceptedAnswers, ...content }, ...extra };
}

/**
 * A STACK request body (F12 slice 10) whose teacher answer is `teacherAnswer`
 * under `answerTest`, with any extra fields or content.
 */
export function stackInput(
	prompt = "Factorise x^2-1.",
	teacherAnswer = "(x-1)(x+1)",
	answerTest = "FacForm",
	{ content = {}, ...extra }: { content?: object; explanation?: unknown; revealOnClose?: unknown } = {},
) {
	return { type: "io.github.m-messer.engageed.stack", prompt, content: { teacherAnswer, answerTest, ...content }, ...extra };
}

/** POSTs a question and returns it, parsed with the shared schema. */
export async function createQuestion(
	app: Express,
	who: SignedInInstructor,
	collectionId: string,
	body: object = mcqInput(),
): Promise<Question> {
	const res = await request(app).post(`/api/collections/${collectionId}/questions`).set("Cookie", who.cookie).send(body);
	if (res.status !== 201) {
		throw new Error(`create question: ${res.status} ${res.text}`);
	}
	return questionResponseSchema.parse(res.body).question;
}
