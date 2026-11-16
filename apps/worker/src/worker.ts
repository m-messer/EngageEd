/** The part of an ioredis client the worker uses, so tests can pass a fake. */
export type WorkerConnection = {
	ping(): Promise<unknown>;
	quit(): Promise<unknown>;
	disconnect(): void;
};

export type WorkerDependencies = {
	connection: WorkerConnection;
	log?: (message: string) => void;
};

export type Worker = {
	/** Resolves once Valkey has answered. */
	ready: Promise<void>;
	/** Closes the connection. Safe to call before `ready` and more than once. */
	stop(): Promise<void>;
};

/**
 * Starts the worker process: waits for Valkey, then reports ready. There are
 * no queues yet; the BullMQ consumers are added on top of this connection.
 */
export function startWorker({ connection, log = console.log }: WorkerDependencies): Worker {
	let stopping: Promise<void> | undefined;
	let isReady = false;

	const ready = connection.ping().then(() => {
		isReady = true;
		log("Worker ready");
	});
	// A stop before Valkey answers rejects the ping; that is not a failure.
	ready.catch(() => undefined);

	return {
		ready,
		stop() {
			stopping ??= (async () => {
				log("Worker shutting down");
				if (isReady) {
					// Lets commands in flight finish before the socket closes.
					await connection.quit().catch(() => connection.disconnect());
				} else {
					connection.disconnect();
				}
				log("Worker stopped");
			})();
			return stopping;
		},
	};
}
