import { Redis } from "ioredis";
import { loadConfig } from "./config";
import { startWorker } from "./worker";

const config = loadConfig();

// BullMQ needs maxRetriesPerRequest to be null on a worker's connection.
const connection = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
let lastError = "";
connection.on("error", (error: Error) => {
	// ioredis emits on every failed reconnect; log each distinct failure once.
	if (error.message !== lastError) {
		lastError = error.message;
		console.error("redis: connection error:", error.message);
	}
});
connection.on("ready", () => {
	lastError = "";
});

const worker = startWorker({ connection });

function shutdown(signal: NodeJS.Signals): void {
	console.log(`${signal} received`);
	worker.stop().then(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
