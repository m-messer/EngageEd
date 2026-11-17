import { createServer } from "node:http";
import { createApp } from "./app";
import { loadConfig } from "./config";
import { createRealtime } from "./realtime";
import { createCollectionsRouter } from "./routes/collections";
import { createQuestionsRouter } from "./routes/questions";
import { createCollectionSessionsRouter, createSessionsRouter } from "./routes/sessions";
import { createAuthService } from "./services/auth";
import { createCollectionStore } from "./services/collections";
import { createHealthCheck } from "./services/health";
import { createLiveSessionStore } from "./services/live-sessions";
import { createOpenIdClient } from "./services/oidc";
import { createPostgres } from "./services/postgres";
import { createQuestionStore } from "./services/questions";
import { createRedisRateLimiter } from "./services/rate-limit";
import { createRedisProbe, createRequestRedisConnection } from "./services/redis";
import { createRedisSessionStore } from "./services/sessions";
import { createRedisSignInFlowStore } from "./services/sign-in-flows";
import { createUserStore } from "./services/users";
import { createShutdown } from "./shutdown";

const config = loadConfig();
const postgres = createPostgres(config.databaseUrl);
const redisProbe = createRedisProbe(config.redisUrl);
const authRedis = createRequestRedisConnection(config.redisUrl, "auth");
const cookie = { secure: config.cookieSecure, maxAgeSeconds: config.sessionTtlSeconds };

const auth = createAuthService({
	users: createUserStore(postgres.db),
	sessions: createRedisSessionStore(authRedis, {
		ttlSeconds: config.sessionTtlSeconds,
		maxAgeSeconds: config.sessionMaxAgeSeconds,
	}),
	flows: createRedisSignInFlowStore(authRedis),
	// Discovers the provider on the first sign-in, not here.
	oidc: createOpenIdClient(config.oidc),
	limiter: createRedisRateLimiter(authRedis),
	limits: config.rateLimits,
	// A sign-in session that ends drops its sockets on every replica. Called
	// only after start-up, once `realtime` below exists.
	onSessionEnded: (sessionId) => realtime.sessionEnded(sessionId),
});
const liveSessions = createLiveSessionStore(postgres.db);
// Socket.IO on /socket.io, with the Redis adapter so every replica shares rooms.
const realtime = createRealtime({ auth, cookie, sessions: liveSessions, redisUrl: config.redisUrl });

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
			router: createQuestionsRouter({ questions: createQuestionStore(postgres.db) }),
		},
		{
			path: "/api/collections/:collectionId/sessions",
			router: createCollectionSessionsRouter({ sessions: liveSessions }),
		},
		{ path: "/api/sessions", router: createSessionsRouter({ sessions: liveSessions, events: realtime }) },
	],
	trustProxy: config.trustProxy,
});

const server = createServer(app);
realtime.attach(server);
server.listen(config.port, () => {
	console.log(`Server running at http://localhost:${config.port}`);
});

const shutdown = createShutdown({
	server,
	closeServices: () =>
		Promise.allSettled([postgres.close(), redisProbe.close(), authRedis.quit()]),
});

// Socket.IO first, or its clients would hold the http server open; then the
// server and the services. realtime.close() is bounded and never rejects.
const onSignal = (signal: NodeJS.Signals) => {
	void realtime.close().then(() => shutdown(signal));
};
process.on("SIGTERM", onSignal);
process.on("SIGINT", onSignal);
