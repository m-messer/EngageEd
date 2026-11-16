import { createApp } from "./app";
import { loadConfig } from "./config";
import { createPostgres } from "./services/postgres";
import { createRedis } from "./services/redis";

const config = loadConfig();
const postgres = createPostgres(config.databaseUrl);
const redis = createRedis(config.redisUrl);

const app = createApp({
	health: {
		probes: {
			postgres: () => postgres.ping(),
			redis: () => redis.ping(),
		},
	},
});

const server = app.listen(config.port, () => {
	console.log(`Server running at http://localhost:${config.port}`);
});

let shuttingDown = false;

function shutdown(signal: NodeJS.Signals): void {
	if (shuttingDown) {
		return;
	}
	shuttingDown = true;
	console.log(`${signal} received, shutting down`);
	server.close(() => {
		Promise.allSettled([postgres.close(), redis.close()]).then(() => process.exit(0));
	});
	// Idle keep-alive connections would otherwise hold the server open.
	server.closeIdleConnections();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
