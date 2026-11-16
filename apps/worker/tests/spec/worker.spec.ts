import { describe, expect, it, vi } from "vitest";
import { startWorker, type WorkerConnection } from "../../src/worker";

function fakeConnection(ping: () => Promise<unknown> = async () => "PONG") {
	return {
		ping: vi.fn(ping),
		quit: vi.fn(async () => "OK"),
		disconnect: vi.fn(),
	} satisfies WorkerConnection;
}

describe("startWorker", () => {
	it("logs that it is ready once Valkey answers", async () => {
		const connection = fakeConnection();
		const log = vi.fn();

		const worker = startWorker({ connection, log });
		await worker.ready;

		expect(connection.ping).toHaveBeenCalledTimes(1);
		expect(log).toHaveBeenCalledWith("Worker ready");
	});

	it("does not report ready while Valkey has not answered", async () => {
		const connection = fakeConnection(() => new Promise(() => undefined));
		const log = vi.fn();

		startWorker({ connection, log });
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(log).not.toHaveBeenCalledWith("Worker ready");
	});

	it("quits the connection when stopped after it was ready", async () => {
		const connection = fakeConnection();
		const log = vi.fn();
		const worker = startWorker({ connection, log });
		await worker.ready;

		await worker.stop();

		expect(connection.quit).toHaveBeenCalledTimes(1);
		expect(log).toHaveBeenLastCalledWith("Worker stopped");
	});

	it("drops the connection when stopped before Valkey answered", async () => {
		const connection = fakeConnection(() => new Promise(() => undefined));
		const worker = startWorker({ connection, log: vi.fn() });

		await worker.stop();

		expect(connection.quit).not.toHaveBeenCalled();
		expect(connection.disconnect).toHaveBeenCalledTimes(1);
	});

	it("falls back to dropping the connection when quit fails", async () => {
		const connection = fakeConnection();
		connection.quit.mockRejectedValueOnce(new Error("Connection is closed."));
		const worker = startWorker({ connection, log: vi.fn() });
		await worker.ready;

		await expect(worker.stop()).resolves.toBeUndefined();

		expect(connection.disconnect).toHaveBeenCalledTimes(1);
	});

	it("stops only once when asked twice", async () => {
		const connection = fakeConnection();
		const worker = startWorker({ connection, log: vi.fn() });
		await worker.ready;

		await Promise.all([worker.stop(), worker.stop()]);

		expect(connection.quit).toHaveBeenCalledTimes(1);
	});
});
