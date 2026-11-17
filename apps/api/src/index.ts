import { createApp } from "./app";
import { loadConfig } from "./config";
import { createCollectionsRouter } from "./routes/collections";
import { createQuestionsRouter } from "./routes/questions";
import { createAuthService } from "./services/auth";
import { createCollectionStore } from "./services/collections";
import { createHealthCheck } from "./services/health";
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

const app = createApp({
	health: createHealthCheck({
		postgres: () => postgres.ping(),
		redis: () => redisProbe.ping(),
	}),
	auth: createAuthService({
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
	}),
	cookie: { secure: config.cookieSecure, maxAgeSeconds: config.sessionTtlSeconds },
	routers: [
		{ path: "/api/collections", router: createCollectionsRouter({ collections: createCollectionStore(postgres.db) }) },
		{
			path: "/api/collections/:collectionId/questions",
			router: createQuestionsRouter({ questions: createQuestionStore(postgres.db) }),
		},
	],
	trustProxy: config.trustProxy,
});

const server = app.listen(config.port, () => {
	console.log(`Server running at http://localhost:${config.port}`);
});

const shutdown = createShutdown({
	server,
	closeServices: () =>
		Promise.allSettled([postgres.close(), redisProbe.close(), authRedis.quit()]),
});

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
