import { describe, expect, it, vi } from "vitest";
import { type ResultsConsumerFactory, startWorker, type WorkerConnection, type WorkerResults } from "../../src/worker";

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

describe("startWorker with results", () => {
	function fakes(consumerReady: () => Promise<unknown> = async () => undefined) {
		const order: string[] = [];
		const connection = fakeConnection();
		connection.quit.mockImplementation(async () => {
			order.push("connection.quit");
			return "OK";
		});
		const pool = { end: vi.fn(async () => void order.push("pool.end")) };
		const redis = { quit: vi.fn(async () => void order.push("redis.quit")), disconnect: vi.fn() };
		const consumer = {
			waitUntilReady: vi.fn(consumerReady),
			close: vi.fn(async () => void order.push("consumer.close")),
		};
		const createConsumer = vi.fn(
			(_options: {
				concurrency: number;
				retention: { completedJobs: number; failedSeconds: number };
				process: (data: unknown) => Promise<void>;
			}) => consumer,
		);
		const start = () =>
			startWorker({
				connection,
				log: vi.fn(),
				results: { pool, redis, concurrency: 3, retention: { completedJobs: 50, failedSeconds: 3600 } } as unknown as WorkerResults,
				createConsumer: createConsumer as unknown as ResultsConsumerFactory,
			});
		return { order, connection, pool, redis, consumer, createConsumer, start };
	}

	it("starts the results consumer with the concurrency, over a processor that checks the job", async () => {
		const { createConsumer, start } = fakes();

		await start().ready;

		expect(createConsumer).toHaveBeenCalledTimes(1);
		const [options] = createConsumer.mock.calls[0];
		expect(options.concurrency).toBe(3);
		await expect(options.process({ seq: 1 })).rejects.toBeDefined();
	});

	it("keeps as many finished jobs as the retention says", async () => {
		const { createConsumer, start } = fakes();

		await start().ready;

		expect(createConsumer.mock.calls[0][0].retention).toEqual({ completedJobs: 50, failedSeconds: 3600 });
	});

	it("is not ready until the consumer is", async () => {
		const { start } = fakes(() => new Promise(() => undefined));
		let ready = false;

		void start().ready.then(() => {
			ready = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(ready).toBe(false);
	});

	it("closes the consumer, then the pool, then both connections, once", async () => {
		const { order, start } = fakes();
		const worker = start();
		await worker.ready;

		await Promise.all([worker.stop(), worker.stop()]);

		expect(order).toEqual(["consumer.close", "pool.end", "redis.quit", "connection.quit"]);
	});

	it("drops both connections, without waiting for jobs, when stopped before it was ready", async () => {
		const { connection, consumer, pool, redis, start } = fakes(() => new Promise(() => undefined));

		await start().stop();

		expect(consumer.close).toHaveBeenCalledWith(true);
		expect(pool.end).toHaveBeenCalledTimes(1);
		expect(redis.quit).not.toHaveBeenCalled();
		expect(redis.disconnect).toHaveBeenCalledTimes(1);
		expect(connection.disconnect).toHaveBeenCalledTimes(1);
	});
});
