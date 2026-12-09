import { describe, expect, it, vi } from "vitest";
import {
	type EvaluateConsumerFactory,
	isFinalAttempt,
	type ResultsConsumerFactory,
	startWorker,
	type TallyQueueFactory,
	type WorkerConnection,
	type WorkerEvaluate,
	type WorkerResults,
} from "../../src/worker";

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

describe("startWorker with answer checks", () => {
	function fakes(evaluateReady: () => Promise<unknown> = async () => undefined) {
		const order: string[] = [];
		const connection = fakeConnection();
		connection.quit.mockImplementation(async () => {
			order.push("connection.quit");
			return "OK";
		});
		const pool = { end: vi.fn(async () => void order.push("pool.end")) };
		const redis = { quit: vi.fn(async () => void order.push("redis.quit")), disconnect: vi.fn() };
		const resultsConsumer = {
			waitUntilReady: vi.fn(async () => undefined),
			close: vi.fn(async () => void order.push("results.close")),
		};
		const evaluateConsumer = {
			waitUntilReady: vi.fn(evaluateReady),
			close: vi.fn(async () => void order.push("evaluate.close")),
		};
		const tallyQueue = { add: vi.fn(async () => undefined), close: vi.fn(async () => void order.push("tallyQueue.close")) };
		const createEvaluateConsumer = vi.fn(
			(_options: {
				concurrency: number;
				process: (data: unknown, attempt: { finalAttempt: boolean }) => Promise<void>;
			}) => evaluateConsumer,
		);
		const createTallyQueue = vi.fn(() => tallyQueue);
		const facade = { check: vi.fn(), equivalent: vi.fn(), has: vi.fn(() => false) };
		const start = () =>
			startWorker({
				connection,
				log: vi.fn(),
				results: { pool, redis, concurrency: 3 } as unknown as WorkerResults,
				createConsumer: (() => resultsConsumer) as unknown as ResultsConsumerFactory,
				evaluate: { concurrency: 2, facade } as unknown as WorkerEvaluate,
				createEvaluateConsumer: createEvaluateConsumer as unknown as EvaluateConsumerFactory,
				createTallyQueue: createTallyQueue as unknown as TallyQueueFactory,
			});
		return { order, connection, redis, evaluateConsumer, tallyQueue, createEvaluateConsumer, createTallyQueue, facade, start };
	}

	it("starts the evaluate consumer beside the results one, with its concurrency, over a processor that checks the job", async () => {
		const { createEvaluateConsumer, createTallyQueue, facade, redis, start } = fakes();

		await start().ready;

		expect(createEvaluateConsumer).toHaveBeenCalledTimes(1);
		const [options] = createEvaluateConsumer.mock.calls[0];
		expect(options.concurrency).toBe(2);
		await expect(options.process({ revision: 1 }, { finalAttempt: false })).rejects.toBeDefined();
		expect(facade.check).not.toHaveBeenCalled();
		// The tally after a check goes on the results connection.
		expect(createTallyQueue).toHaveBeenCalledWith(redis);
	});

	it("is not ready until the evaluate consumer is", async () => {
		const { start } = fakes(() => new Promise(() => undefined));
		let ready = false;

		void start().ready.then(() => {
			ready = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(ready).toBe(false);
	});

	it("closes both consumers, then the tally queue, then the pool and the connections, once", async () => {
		const { order, start } = fakes();
		const worker = start();
		await worker.ready;

		await Promise.all([worker.stop(), worker.stop()]);

		expect(order.slice(0, 2).sort()).toEqual(["evaluate.close", "results.close"]);
		expect(order.slice(2)).toEqual(["tallyQueue.close", "pool.end", "redis.quit", "connection.quit"]);
	});

	it("drops the evaluate consumer without waiting for checks when stopped before it was ready", async () => {
		const { evaluateConsumer, start } = fakes(() => new Promise(() => undefined));

		await start().stop();

		expect(evaluateConsumer.close).toHaveBeenCalledWith(true);
	});

	it("does not wait for the tally queue to close when stopped before Valkey answered, since it never would", async () => {
		const { redis, tallyQueue, start } = fakes(() => new Promise(() => undefined));
		tallyQueue.close.mockImplementation(() => new Promise(() => undefined));

		await start().stop();

		expect(tallyQueue.close).toHaveBeenCalledTimes(1);
		expect(redis.disconnect).toHaveBeenCalledTimes(1);
	});
});

describe("isFinalAttempt", () => {
	it("is true only on the job's last attempt, and on the only one of a job without retries", () => {
		expect(isFinalAttempt({ attemptsMade: 0, opts: { attempts: 5 } })).toBe(false);
		expect(isFinalAttempt({ attemptsMade: 3, opts: { attempts: 5 } })).toBe(false);
		expect(isFinalAttempt({ attemptsMade: 4, opts: { attempts: 5 } })).toBe(true);
		expect(isFinalAttempt({ attemptsMade: 0, opts: {} })).toBe(true);
	});
});
