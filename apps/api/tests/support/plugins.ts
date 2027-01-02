import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { createCheckerFacade } from "@engageed/checkers";
import { type schema } from "@engageed/db";
import type { QuestionRegistry } from "@engageed/plugin-sdk";
import { checkersFor, type ServerQuestionPlugin } from "@engageed/plugin-sdk/server";
import type { EvaluateJob } from "@engageed/shared";
import { createCollectionsRouter } from "../../src/routes/collections";
import { createParticipantsRouter } from "../../src/routes/participants";
import { createQuestionsRouter } from "../../src/routes/questions";
import { createCollectionSessionsRouter, createSessionsRouter } from "../../src/routes/sessions";
import { createAnswerPreviewService } from "../../src/services/answer-preview";
import { createCollectionStore } from "../../src/services/collections";
import type { EvaluateQueue } from "../../src/services/evaluate-queue";
import type { ResultsQueue } from "../../src/services/results-queue";
import { createLiveSessionStore } from "../../src/services/live-sessions";
import { createParticipantStore } from "../../src/services/participants";
import type { Postgres } from "../../src/services/postgres";
import { createQuestionStore, type QuestionStore } from "../../src/services/questions";
import { createResponseStore, type ResponseStore } from "../../src/services/responses";
import { createUserStore } from "../../src/services/users";
import { createMemoryRateLimiter, createTestApp, type TestAppOptions } from "./auth";
import { TEST_CHECKER_TIMEOUT_MS } from "./checkers";
import { TEST_PARTICIPANT_TOKEN } from "./participants";
import { brokenRedis } from "./previews";
import { TEST_RESPONSE_LIMITS } from "./responses";

/*
 * F14 "freeze plugin contract v1", API slice (ADR-015): the seam the
 * acceptance tests build the API from with a registry of their own choosing.
 *
 * The API dispatches everything that depends on a question's type through a
 * `QuestionRegistry` of server plugins, built once in src/index.ts from
 * `PLUGINS`. Every factory that builds a service or router which reads,
 * writes, opens, answers, tallies or previews a question takes that registry
 * as an option named `registry`, beside the options it takes today: the
 * question store and the response store as a second argument after the
 * database, the live session store in the options it already has beside
 * `newJoinCode`, and the answer preview service, the questions router, the
 * participants router and the sessions router in their options objects. An
 * implementation is free to use it in only some of them, since the tests
 * pass it to every one; leaving it out means the registry of the bundled
 * `PLUGINS`, so the tests written before F14 keep building the app as they
 * did.
 *
 * Until the factories declare the option, it is passed through casts, so this
 * file compiles either way; at run time a factory that ignores it shows up
 * as a question type the app does not know.
 */

type Database = NodePgDatabase<typeof schema>;

type AppRouters = NonNullable<TestAppOptions["routers"]>;

/** The registry the API dispatches through: of server plugins, as `PLUGINS` holds them. */
export type ServerRegistry = QuestionRegistry<ServerQuestionPlugin>;

/** `options` with the registry added, typed as the options the factory declares today. */
function withRegistry<Options extends object>(options: Options, registry: ServerRegistry): Options {
	const extended = { ...options, registry };
	return extended;
}

/** The question store over `db`, given the registry as its second argument. */
export function questionStoreWith(db: Database, registry: ServerRegistry): QuestionStore {
	const create = createQuestionStore as (db: Database, options: { registry: ServerRegistry }) => QuestionStore;
	return create(db, { registry });
}

/** The response store over `db`, given the registry as its second argument. */
export function responseStoreWith(db: Database, registry: ServerRegistry): ResponseStore {
	const create = createResponseStore as (db: Database, options: { registry: ServerRegistry }) => ResponseStore;
	return create(db, { registry });
}

export type PluginApp = ReturnType<typeof createPluginApp>;

/**
 * The real app, as src/index.ts builds it, over Postgres and the given
 * registry: users, collections, questions, sessions and participants, each
 * service and router given the registry. Sign-in sessions, the rate limiter
 * and the results counter are in memory, the evaluate queue records what it
 * is given, and the preview cache is a Valkey connection that fails every
 * command, which the cache treats as a miss; so only Postgres is needed. The
 * checker facades are built with `checkersFor` from the registry and empty
 * configuration, which for a registry without a checked plugin is none.
 */
export function createPluginApp({
	postgres,
	registry,
	log = () => undefined,
	sessionsRouter,
	routers,
	trustProxy,
}: {
	postgres: Postgres;
	registry: ServerRegistry;
	log?: (message: string) => void;
	/**
	 * Later features' options for the sessions router, beside the ones this
	 * app gives it, built from the app's database, registry, results counter
	 * and log: F19's screen service.
	 */
	sessionsRouter?: (shared: { db: Database; registry: ServerRegistry; resultsQueue: ResultsQueue; log: (message: string) => void }) => object;
	/** Later features' routers, mounted after these and built from the same shared services: F19's presenters router. */
	routers?: (shared: { db: Database; registry: ServerRegistry; resultsQueue: ResultsQueue; log: (message: string) => void }) => AppRouters;
	/** As TRUST_PROXY gives it, for tests that count requests per address. */
	trustProxy?: number;
}) {
	const db = postgres.db;
	const evaluated: EvaluateJob[] = [];
	const notified: { sessionId: string; questionId: string }[] = [];
	const evaluateQueue: EvaluateQueue = {
		async enqueue(job) {
			evaluated.push(job);
		},
	};
	const resultsQueue: ResultsQueue = {
		async notify(sessionId: string, questionId: string) {
			notified.push({ sessionId, questionId });
		},
		async version() {
			return notified.length;
		},
	};
	const authoringCheckers = createCheckerFacade({
		checkers: checkersFor(registry, {}, "check"),
		timeoutMs: TEST_CHECKER_TIMEOUT_MS,
	});
	const previewCheckers = createCheckerFacade({
		checkers: checkersFor(registry, {}, "preview"),
		timeoutMs: TEST_CHECKER_TIMEOUT_MS,
	});
	const questions = questionStoreWith(db, registry);
	const responses = responseStoreWith(db, registry);
	const sessions = createLiveSessionStore(db, withRegistry({}, registry));
	const participants = createParticipantStore(db, withRegistry({}, registry));
	const answerPreviews = createAnswerPreviewService(
		withRegistry({ db, checkers: previewCheckers, redis: brokenRedis(), log }, registry),
	);
	const test = createTestApp({
		users: createUserStore(db),
		errors: { log },
		trustProxy,
		routers: [
			{ path: "/api/collections", router: createCollectionsRouter({ collections: createCollectionStore(db) }) },
			{
				path: "/api/collections/:collectionId/questions",
				router: createQuestionsRouter(withRegistry({ questions, checkers: authoringCheckers }, registry)),
			},
			{
				path: "/api/collections/:collectionId/sessions",
				router: createCollectionSessionsRouter({ sessions }),
			},
			{
				path: "/api/sessions",
				router: createSessionsRouter(
					withRegistry(
						{
							sessions,
							events: { sessionChanged: () => undefined },
							responses,
							resultsQueue,
							...sessionsRouter?.({ db, registry, resultsQueue, log }),
						},
						registry,
					),
				),
			},
			{
				path: "/api/participants",
				router: createParticipantsRouter(
					withRegistry(
						{
							participants,
							limiter: createMemoryRateLimiter(),
							limits: { joinMaxPerIp: 1000, joinWindowSeconds: 300, ...TEST_RESPONSE_LIMITS },
							participantToken: TEST_PARTICIPANT_TOKEN,
							cookie: { secure: false },
							responses,
							resultsQueue,
							evaluateQueue,
							answerPreviews,
						},
						registry,
					),
				),
			},
			...(routers?.({ db, registry, resultsQueue, log }) ?? []),
		],
	});
	return { app: test.app, oidc: test.oidc, evaluated, notified, resultsQueue };
}
