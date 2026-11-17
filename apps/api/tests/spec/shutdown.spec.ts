import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createShutdown } from "../../src/shutdown";

let server: Server | undefined;
/** Resolves when the server has received the request to /slow. */
let slowReceived: Promise<void>;

afterEach(() => {
	server?.closeAllConnections();
	server?.close();
	server = undefined;
});

/** A server with a fast route and one that never answers. */
async function startServer(): Promise<number> {
	let received: () => void = () => undefined;
	slowReceived = new Promise((resolve) => (received = resolve));
	server = createServer((req, res) => {
		if (req.url === "/hang") {
			res.writeHead(200);
			res.write("started");
			return;
		}
		if (req.url === "/slow") {
			received();
			setTimeout(() => res.end("done"), 50);
			return;
		}
		res.end("ok");
	});
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	return typeof address === "object" && address ? address.port : 0;
}

function get(port: number, path: string): Promise<IncomingMessage> {
	return new Promise((resolve, reject) => {
		request({ port, path, host: "127.0.0.1", agent: false }, resolve).on("error", reject).end();
	});
}

function body(res: IncomingMessage): Promise<string> {
	return new Promise((resolve, reject) => {
		let text = "";
		res.on("data", (chunk) => (text += chunk));
		res.on("end", () => resolve(text));
		res.on("error", reject);
		res.on("aborted", () => reject(new Error("aborted")));
	});
}

function harness(deadlineMs: number) {
	const closeServices = vi.fn(async () => undefined);
	let exited: (code: number) => void = () => undefined;
	const exitCode = new Promise<number>((resolve) => (exited = resolve));
	const exit = vi.fn((code: number) => exited(code));
	const shutdown = createShutdown({
		server: server!,
		closeServices,
		deadlineMs,
		exit,
		log: () => undefined,
	});
	return { shutdown, closeServices, exit, exitCode };
}

describe("createShutdown", () => {
	it("closes the services and exits 0 straight away when nothing is open", async () => {
		await startServer();
		const { shutdown, closeServices, exitCode } = harness(5000);
		const started = Date.now();

		shutdown("SIGTERM");

		expect(await exitCode).toBe(0);
		expect(closeServices).toHaveBeenCalledTimes(1);
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it("lets a request in flight finish before closing the services", async () => {
		const port = await startServer();
		const { shutdown, closeServices, exitCode } = harness(5000);
		const pending = get(port, "/slow");
		// Shutting down before the request arrives would refuse it, not finish it.
		await slowReceived;

		shutdown("SIGTERM");

		expect(await body(await pending)).toBe("done");
		expect(await exitCode).toBe(0);
		expect(closeServices).toHaveBeenCalledTimes(1);
	});

	it("cuts connections still open at the deadline, then closes the services and exits 0", async () => {
		const port = await startServer();
		const { shutdown, closeServices, exit, exitCode } = harness(100);
		const res = await get(port, "/hang");
		const received = body(res);
		const started = Date.now();

		shutdown("SIGTERM");

		expect(await exitCode).toBe(0);
		expect(Date.now() - started).toBeGreaterThanOrEqual(90);
		expect(Date.now() - started).toBeLessThan(2000);
		expect(closeServices).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledTimes(1);
		await expect(received).rejects.toThrow();
	});

	it("ignores a second signal", async () => {
		await startServer();
		const { shutdown, closeServices, exitCode } = harness(5000);

		shutdown("SIGTERM");
		shutdown("SIGINT");

		expect(await exitCode).toBe(0);
		expect(closeServices).toHaveBeenCalledTimes(1);
	});

	it("exits even when closing the services hangs", async () => {
		await startServer();
		let exited: (code: number) => void = () => undefined;
		const exitCode = new Promise<number>((resolve) => (exited = resolve));
		const shutdown = createShutdown({
			server: server!,
			closeServices: () => new Promise(() => undefined),
			exit: (code) => exited(code),
			log: () => undefined,
		});

		shutdown("SIGTERM");

		expect(await exitCode).toBe(0);
	}, 5000);

	it("closes Socket.IO first, and only then stops the http server and closes the services", async () => {
		const port = await startServer();
		const order: string[] = [];
		let realtimeClosed: () => void = () => undefined;
		let exited: (code: number) => void = () => undefined;
		const exitCode = new Promise<number>((resolve) => (exited = resolve));
		const closeServer = vi.spyOn(server!, "close");
		const shutdown = createShutdown({
			server: server!,
			realtime: {
				close: () => {
					order.push("realtime");
					return new Promise<void>((resolve) => (realtimeClosed = resolve));
				},
			},
			closeServices: async () => {
				order.push("services");
			},
			exit: (code) => exited(code),
			log: () => undefined,
		});

		shutdown("SIGTERM");
		await new Promise((resolve) => setTimeout(resolve, 50));

		// The server still answers while Socket.IO is closing.
		expect(order).toEqual(["realtime"]);
		expect(closeServer).not.toHaveBeenCalled();
		expect(await body(await get(port, "/"))).toBe("ok");

		realtimeClosed();
		expect(await exitCode).toBe(0);
		expect(order).toEqual(["realtime", "services"]);
		expect(closeServer).toHaveBeenCalledTimes(1);
	});
});
