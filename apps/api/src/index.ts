import { createApp } from "./app";
import { loadConfig } from "./config";
import { createAuthService } from "./services/auth";
import { createHealthCheck } from "./services/health";
import { createPasswordHasher } from "./services/passwords";
import { createPostgres } from "./services/postgres";
import { createRedisRateLimiter } from "./services/rate-limit";
import { createRedisProbe, createRequestRedisConnection } from "./services/redis";
import { createRedisSessionStore } from "./services/sessions";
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
		limiter: createRedisRateLimiter(authRedis),
		passwords: createPasswordHasher(),
		limits: config.rateLimits,
	}),
	cookie: { secure: config.cookieSecure, maxAgeSeconds: config.sessionTtlSeconds },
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
