import type { Server } from "node:http";

/** Under compose's 10 s stop grace period, so the services close before SIGKILL. */
export const DEFAULT_SHUTDOWN_DEADLINE_MS = 8000;

/** How long closing the services may take before the process exits anyway. */
const SERVICE_CLOSE_TIMEOUT_MS = 1500;

export type ShutdownOptions = {
	server: Server;
	/** Closes Postgres, Redis and so on, once no request needs them. */
	closeServices: () => Promise<unknown>;
	/** How long open connections get to finish before they are cut. */
	deadlineMs?: number;
	exit?: (code: number) => void;
	log?: (message: string) => void;
};

/**
 * Returns a signal handler that stops accepting connections, lets requests
 * in flight finish, closes the services and exits 0. Connections still open
 * at the deadline (keep-alive stragglers, slow clients, later WebSockets) are
 * cut so the services are still closed cleanly. Socket.IO must be closed
 * before this runs, or its handshake requests count as open connections.
 */
export function createShutdown({
	server,
	closeServices,
	deadlineMs = DEFAULT_SHUTDOWN_DEADLINE_MS,
	exit = (code) => process.exit(code),
	log = console.log,
}: ShutdownOptions): (signal: NodeJS.Signals) => void {
	let started = false;
	let finishing = false;

	function finish(): void {
		if (finishing) {
			return;
		}
		finishing = true;
		const timeout = new Promise((resolve) => setTimeout(resolve, SERVICE_CLOSE_TIMEOUT_MS).unref());
		Promise.race([Promise.allSettled([closeServices()]), timeout]).then(() => exit(0));
	}

	return (signal) => {
		if (started) {
			return;
		}
		started = true;
		log(`${signal} received, shutting down`);
		server.close(finish);
		// Idle keep-alive connections would otherwise hold the server open.
		server.closeIdleConnections();
		// Unref'd: if everything closes first, it must not keep the process alive.
		setTimeout(() => {
			log(`Connections still open after ${deadlineMs}ms, closing them`);
			server.closeAllConnections();
			finish();
		}, deadlineMs).unref();
	};
}
