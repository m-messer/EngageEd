import { createServer } from "node:http";
import { Queue } from "bullmq";
import { PLUGINS } from "@engageed/plugins";
import { EVALUATE_QUEUE_NAME, type EvaluateJob, RESULTS_QUEUE_NAME, type ResultsJob } from "@engageed/shared";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { buildQuestionTypes } from "./plugins";
import { createRealtime } from "./realtime";
import { createCollectionsRouter } from "./routes/collections";
import { createParticipantsRouter } from "./routes/participants";
import { createQuestionsRouter } from "./routes/questions";
import { createCollectionSessionsRouter, createSessionsRouter } from "./routes/sessions";
import { createAnswerPreviewService } from "./services/answer-preview";
import { createAuthService } from "./services/auth";
import { createCollectionStore } from "./services/collections";
import { createEvaluateQueue } from "./services/evaluate-queue";
import { createHealthCheck } from "./services/health";
import { createLiveSessionStore } from "./services/live-sessions";
import { createOpenIdClient } from "./services/oidc";
import { createParticipantStore } from "./services/participants";
import { createPostgres } from "./services/postgres";
import { createQuestionStore } from "./services/questions";
import { createRedisRateLimiter } from "./services/rate-limit";
import { createRedisProbe, createRequestRedisConnection } from "./services/redis";
import { createResponseStore } from "./services/responses";
import { createResultsQueue } from "./services/results-queue";
import { createRedisSessionStore } from "./services/sessions";
import { createRedisSignInFlowStore } from "./services/sign-in-flows";
import { createUserStore } from "./services/users";
import { createShutdown } from "./shutdown";

const config = loadConfig();
// Before any connection opens: a malformed plugin, or a checker whose
// variables its plugin refuses, stops the process here, naming the plugin (ADR-015).
const { registry, checkers, previewCheckers } = buildQuestionTypes(PLUGINS, config, console.log);
const postgres = createPostgres(config.databaseUrl);
const redisProbe = createRedisProbe(config.redisUrl);
const authRedis = createRequestRedisConnection(config.redisUrl, "auth");
const cookie = { secure: config.cookieSecure, maxAgeSeconds: config.sessionTtlSeconds };
const limiter = createRedisRateLimiter(authRedis);

const auth = createAuthService({
	users: createUserStore(postgres.db),
	sessions: createRedisSessionStore(authRedis, {
		ttlSeconds: config.sessionTtlSeconds,
		maxAgeSeconds: config.sessionMaxAgeSeconds,
	}),
	flows: createRedisSignInFlowStore(authRedis),
	// Discovers the provider on the first sign-in, not here.
	oidc: createOpenIdClient(config.oidc),
	limiter,
	limits: config.rateLimits,
	// A sign-in session that ends drops its sockets on every replica. Called
	// only after start-up, once `realtime` below exists.
	onSessionEnded: (sessionId) => realtime.sessionEnded(sessionId),
});
const liveSessions = createLiveSessionStore(postgres.db, { registry });
const participants = createParticipantStore(postgres.db);
// A plugin's refused student content is logged by plugin and path, never the content.
const responses = createResponseStore(postgres.db, { registry, log: console.error });
// Live results (ADR-009): the seq counters and the BullMQ queue the worker
// consumes share one request connection, so an outage answers 503 quickly.
// BullMQ does not close a connection it was given; createShutdown does.
const resultsRedis = createRequestRedisConnection(config.redisUrl, "results");
const resultsJobs = new Queue<ResultsJob>(RESULTS_QUEUE_NAME, { connection: resultsRedis });
// Without a listener an 'error' event would crash the process; the message names no answer.
resultsJobs.on("error", (error) => console.error("results queue:", error.message));
const resultsQueue = createResultsQueue(resultsRedis, resultsJobs, { batchMs: config.resultsBatchMs });
// Answer checks (ADR-013) are queued on the same request connection.
const evaluateJobs = new Queue<EvaluateJob>(EVALUATE_QUEUE_NAME, { connection: resultsRedis });
evaluateJobs.on("error", (error) => console.error("evaluate queue:", error.message));
const evaluateQueue = createEvaluateQueue(evaluateJobs);
// Socket.IO on /socket.io, with the Redis adapter so every replica shares rooms.
const realtime = createRealtime({
	auth,
	cookie,
	sessions: liveSessions,
	participants,
	participantToken: config.participantToken,
	redisUrl: config.redisUrl,
});

const app = createApp({
	health: createHealthCheck({
		postgres: () => postgres.ping(),
		redis: () => redisProbe.ping(),
	}),
	auth,
	cookie,
	routers: [
		{ path: "/api/collections", router: createCollectionsRouter({ collections: createCollectionStore(postgres.db) }) },
		{
			path: "/api/collections/:collectionId/questions",
			router: createQuestionsRouter({
				questions: createQuestionStore(postgres.db, { registry }),
				registry,
				checkers,
			}),
		},
		{
			path: "/api/collections/:collectionId/sessions",
			router: createCollectionSessionsRouter({ sessions: liveSessions }),
		},
		{ path: "/api/sessions", router: createSessionsRouter({ sessions: liveSessions, events: realtime, responses, resultsQueue, registry }) },
		{
			path: "/api/participants",
			router: createParticipantsRouter({
				participants,
				limiter,
				limits: config.rateLimits,
				participantToken: config.participantToken,
				cookie,
				// Beside the sign-in limit's keys (engageed:ratelimit:signin:ip:...).
				keyPrefix: "engageed:ratelimit:",
				responses,
				resultsQueue,
				evaluateQueue,
				registry,
				// Previews and their cache use the results' request connection, and
				// their own facade, which reaches the preview pool (ADR-014).
				answerPreviews: createAnswerPreviewService({
					db: postgres.db,
					checkers: previewCheckers,
					redis: resultsRedis,
					log: console.log,
					registry,
				}),
			}),
		},
	],
	trustProxy: config.trustProxy,
});

const server = createServer(app);
realtime.attach(server);
server.listen(config.port, () => {
	console.log(`Server running at http://localhost:${config.port}`);
});

// Socket.IO first (its clients would hold the http server open), then the
// server and the services: see createShutdown.
const shutdown = createShutdown({
	server,
	realtime,
	closeServices: () =>
		Promise.allSettled([
			postgres.close(),
			redisProbe.close(),
			authRedis.quit(),
			// The queues first: they run commands on their connection while closing.
			Promise.allSettled([resultsJobs.close(), evaluateJobs.close()]).finally(() => resultsRedis.quit()),
		]),
});

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
