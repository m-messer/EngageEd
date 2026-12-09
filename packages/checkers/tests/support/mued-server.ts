import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { MuEdRequest } from "./lambda-emulator.js";

/**
 * A fake of compareExpressions served over plain HTTP, as a deployment
 * behind an HTTP gateway (such as API Gateway or a Lambda function URL)
 * serves it: µEd requests are posted straight to `/evaluate`, and the answer
 * is the µEd body with the real HTTP status, without the emulator's Lambda
 * proxy wrapping. Tests choose what each request answers.
 */

/** One request the fake received. */
export interface RecordedRequest {
	method: string;
	path: string;
	headers: IncomingMessage["headers"];
	/** The body, parsed as the µEd request. */
	muEd: MuEdRequest;
}

/** What the fake answers: an HTTP status and the raw body. */
export interface MuEdReply {
	status: number;
	rawBody: string;
}

/** Decides the reply to one request. Returning `"hang"` never answers. */
export type MuEdHandler = (request: RecordedRequest) => MuEdReply | "hang";

/** A running fake µEd server. */
export interface FakeMuEdServer {
	/** The base URL to give the adapter, without a trailing slash. */
	url: string;
	requests: RecordedRequest[];
	close(): Promise<void>;
}

/** A µEd answer with its status, the body given as a value. */
export function muEdReply(status: number, body: unknown): MuEdReply {
	return { status, rawBody: JSON.stringify(body) };
}

/** Starts a fake µEd server on a free port of 127.0.0.1. */
export async function startFakeMuEdServer(handler: MuEdHandler): Promise<FakeMuEdServer> {
	const requests: RecordedRequest[] = [];
	const hanging = new Set<ServerResponse>();

	const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
		});
		request.on("end", () => {
			let muEd: MuEdRequest = {};
			try {
				muEd = JSON.parse(Buffer.concat(chunks).toString("utf8")) as MuEdRequest;
			} catch {
				// Recorded as empty; the assertions on the request then fail.
			}
			const recorded: RecordedRequest = {
				method: request.method ?? "",
				path: request.url ?? "",
				headers: request.headers,
				muEd,
			};
			requests.push(recorded);
			if (recorded.method !== "POST" || recorded.path !== "/evaluate") {
				response.writeHead(404, { "Content-Type": "text/plain" });
				response.end("Not Found");
				return;
			}
			const reply = handler(recorded);
			if (reply === "hang") {
				hanging.add(response);
				response.on("close", () => {
					hanging.delete(response);
				});
				return;
			}
			response.writeHead(reply.status, { "Content-Type": "application/json" });
			response.end(reply.rawBody);
		});
	});

	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address() as AddressInfo;

	return {
		url: `http://127.0.0.1:${address.port}`,
		requests,
		close() {
			for (const response of hanging) {
				response.destroy();
			}
			server.closeAllConnections();
			return new Promise((resolve) => {
				server.close(() => resolve());
			});
		},
	};
}
