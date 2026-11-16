import { createApp } from "./app";
import { loadConfig } from "./config";
import { createHealthCheck } from "./services/health";
import { createPostgres } from "./services/postgres";
import { createRedisProbe } from "./services/redis";
import { createShutdown } from "./shutdown";

const config = loadConfig();
const postgres = createPostgres(config.databaseUrl);
const redisProbe = createRedisProbe(config.redisUrl);

const app = createApp({
	health: createHealthCheck({
		postgres: () => postgres.ping(),
		redis: () => redisProbe.ping(),
	}),
});

const server = app.listen(config.port, () => {
	console.log(`Server running at http://localhost:${config.port}`);
});

const shutdown = createShutdown({
	server,
	closeServices: () => Promise.allSettled([postgres.close(), redisProbe.close()]),
});

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
