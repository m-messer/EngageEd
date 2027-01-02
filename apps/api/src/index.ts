import { createServer } from "node:http";
import { Queue } from "bullmq";
import { createInstalledPluginSource, createPluginHost, watchInstalledPlugins } from "@engageed/plugin-host";
import { PLUGINS } from "@engageed/plugins";
import { EVALUATE_QUEUE_NAME, type EvaluateJob, RESULTS_QUEUE_NAME, type ResultsJob } from "@engageed/shared";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { buildQuestionCheckers, buildQuestionTypes } from "./plugins";
import { createRealtime } from "./realtime";
import { createCollectionsRouter } from "./routes/collections";
import { createParticipantsRouter } from "./routes/participants";
import { createPluginsRouter } from "./routes/plugins";
import { createPresentersRouter } from "./routes/presenters";
import { createQuestionsRouter } from "./routes/questions";
import { createCollectionSessionsRouter, createSessionsRouter } from "./routes/sessions";
import { createAnswerPreviewService } from "./services/answer-preview";
import { createAuthService } from "./services/auth";
import { createCollectionStore } from "./services/collections";
import { createEvaluateQueue } from "./services/evaluate-queue";
import { createHealthCheck } from "./services/health";
import { createInstalledPluginList } from "./services/installed-plugin-list";
import { createLiveSessionStore } from "./services/live-sessions";
import { createOpenIdClient } from "./services/oidc";
import { createParticipantStore } from "./services/participants";
import { createPluginFileStore, createPluginVersionRows } from "./services/plugin-files";
import { createPostgres } from "./services/postgres";
import { createPresenterScreenService } from "./services/presenter-screen";
import { createPresenterStore } from "./services/presenters";
import { createQaStore } from "./services/qa";
import { createQuestionStore } from "./services/questions";
import { createRedisRateLimiter } from "./services/rate-limit";
import { createRedisConnection, createRedisProbe, createRequestRedisConnection } from "./services/redis";
import { createResponseStore } from "./services/responses";
import { createResultsQueue } from "./services/results-queue";
import { createRedisSessionStore } from "./services/sessions";
import { createRedisSignInFlowStore } from "./services/sign-in-flows";
import { createUserStore } from "./services/users";
import { createShutdown } from "./shutdown";

const config = loadConfig();
// Before any connection opens: a malformed bundled plugin, or a checker whose
// variables its plugin refuses, stops the process here, naming the plugin
// (ADR-015). Only a check: what the services use comes from the host below.
buildQuestionTypes(PLUGINS, config, console.log);
const postgres = createPostgres(config.databaseUrl);
// The bundled plugins and those installed while this runs (ADR-016). The
// registry and the facades ask for the current ones each time, so every
// service keeps the objects it is given here.
const pluginHost = createPluginHost({
	bundled: PLUGINS,
	source: createInstalledPluginSource(postgres.db),
	trustedKeys: config.pluginTrustedKeys,
	checkerHosts: config.pluginCheckerHosts,
	buildParts: (candidate, storedSettings) => buildQuestionCheckers(candidate, config, console.log, storedSettings),
	log: console.error,
});
const { registry } = pluginHost;
// What browsers are told of the installed plugins and given of their files
// (ADR-016), from the request's snapshot, so a response's header and the list
// it carries agree.
const pluginFiles = createPluginFileStore({
	rows: createPluginVersionRows(postgres.db),
	trustedKeys: config.pluginTrustedKeys,
	log: console.error,
});
const installedPluginList = createInstalledPluginList({
	current: () => pluginHost.current(),
	stylesheet: (version) => pluginFiles.stylesheet(version),
});
const checkers = pluginHost.facade((parts) => parts.checkers);
const previewCheckers = pluginHost.facade((parts) => parts.previewCheckers);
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
// Both ask the installed plugins whether the question on screen is a Q&A slot (F18).
const participants = createParticipantStore(postgres.db, { registry });
// Audience questions (F18), which the student routes and the instructor's list share.
const qa = createQaStore(postgres.db, { registry });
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
// What a projector shows (ADR-017); a question it cannot show is logged by plugin, never its content.
const screens = createPresenterScreenService(postgres.db, { registry, resultsQueue, log: console.error });
// Projector pairing codes (ADR-017) live on the sign-in request connection,
// beside the sessions and the rate limits, so an outage answers 503 quickly.
const presenters = createPresenterStore(postgres.db, { redis: authRedis });
// Socket.IO on /socket.io, with the Redis adapter so every replica shares rooms.
const realtime = createRealtime({
	auth,
	cookie,
	sessions: liveSessions,
	participants,
	participantToken: config.participantToken,
	screens,
	pluginHost,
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
		{ path: "/api/plugins", router: createPluginsRouter({ installedPlugins: installedPluginList }) },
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
		{
			path: "/api/sessions",
			router: createSessionsRouter({ sessions: liveSessions, events: realtime, responses, resultsQueue, registry, qa, screens, presenters }),
		},
		{
			path: "/api/presenters",
			router: createPresentersRouter({
				presenters,
				screens,
				limiter,
				limits: config.rateLimits,
				participantToken: config.participantToken,
				cookie,
				// The participants router's, so pairing counts on the join limit's keys (engageed:ratelimit:join:ip:...).
				keyPrefix: "engageed:ratelimit:",
				events: realtime,
			}),
		},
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
				// qa:asked and qa:withdrawn reach only the instructor room.
				qa,
				events: realtime,
			}),
		},
	],
	trustProxy: config.trustProxy,
	pluginHost,
	installedPlugins: { digest: () => pluginHost.current().digest, files: pluginFiles },
});

const server = createServer(app);
realtime.attach(server);

// Its own connection, since a subscribed one takes no other commands. Not a
// request connection: it waits out an outage, however long, and subscribes again.
const pluginsRedis = createRedisConnection(config.redisUrl, {
	name: "plugins",
	connectionName: "engageed:plugins",
	maxRetriesPerRequest: null,
});
// Settles once the installed plugins are loaded or cannot be: Postgres and
// each plugin have a time limit, so one that does not answer only delays it.
const watching = watchInstalledPlugins(pluginHost, pluginsRedis);

/** Stops watching, then closes the connection. During boot it waits for the first refresh, for as long as createShutdown allows. */
async function closePluginWatch(): Promise<void> {
	(await watching).stop();
	if (pluginsRedis.status === "ready") {
		await pluginsRedis.quit();
	} else {
		pluginsRedis.disconnect();
	}
}

// Socket.IO first (its clients would hold the http server open), then the
// server and the services: see createShutdown.
const shutdown = createShutdown({
	server,
	realtime,
	closeServices: () =>
		Promise.allSettled([
			closePluginWatch(),
			postgres.close(),
			redisProbe.close(),
			authRedis.quit(),
			// The queues first: they run commands on their connection while closing.
			Promise.allSettled([resultsJobs.close(), evaluateJobs.close()]).finally(() => resultsRedis.quit()),
		]),
});

let isStopping = false;
function stop(signal: NodeJS.Signals): void {
	isStopping = true;
	shutdown(signal);
}

process.on("SIGTERM", stop);
process.on("SIGINT", stop);

// After the signals are handled, so one that arrives while the plugins load
// still shuts down cleanly, and never starts to listen afterwards.
void watching.then(() => {
	if (!isStopping) {
		server.listen(config.port, () => {
			console.log(`Server running at http://localhost:${config.port}`);
		});
	}
});
