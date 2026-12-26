import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A fake of the AWS Lambda runtime interface emulator that the
 * compareExpressions image runs on port 8080. It accepts invocations at the
 * emulator's path, records each Lambda proxy event, and answers as the
 * handler inside the image does: HTTP 200 with a proxy result whose `body`
 * is a JSON string. Tests choose what each invocation answers.
 */

/** The path the emulator serves invocations on. */
export const INVOCATIONS_PATH = "/2015-03-31/functions/function/invocations";

/** The µEd version compareExpressions serves, sent and echoed in `X-Api-Version`. */
export const MUED_VERSION = "0.1.0";

/** A Lambda proxy event, as the adapter sends it. */
export interface ProxyEvent {
	rawPath?: string;
	headers?: Record<string, string>;
	body?: string;
	[key: string]: unknown;
}

/** One invocation the fake received. */
export interface RecordedInvocation {
	method: string;
	path: string;
	event: ProxyEvent;
	/** The event's `body`, parsed as the µEd request. */
	muEd: MuEdRequest;
}

/** The µEd evaluate request, as far as the tests look into it. */
export interface MuEdRequest {
	submission?: { type?: string; content?: { expression?: string } };
	task?: { referenceSolution?: { expression?: string } };
	configuration?: { params?: Record<string, unknown> };
	preSubmissionFeedback?: { enabled?: boolean };
	[key: string]: unknown;
}

/** What the fake answers: the raw HTTP status and body the emulator sends. */
export interface EmulatorReply {
	httpStatus?: number;
	rawBody: string;
}

/** Decides the reply to one invocation. Returning `"hang"` never answers. */
export type InvocationHandler = (invocation: RecordedInvocation) => EmulatorReply | "hang";

/** A running fake emulator. */
export interface FakeLambdaEmulator {
	/** The base URL to give the adapter, without a trailing slash. */
	url: string;
	invocations: RecordedInvocation[];
	/** Replaces how the fake answers. */
	answerWith(handler: InvocationHandler): void;
	close(): Promise<void>;
}

/** Wraps a handler result in the proxy result the image's handler returns. */
export function proxyResult(statusCode: number, body: unknown): EmulatorReply {
	return {
		rawBody: JSON.stringify({
			statusCode,
			headers: { "X-Api-Version": MUED_VERSION },
			body: JSON.stringify(body),
			isBase64Encoded: false,
		}),
	};
}

/** The evaluation feedback list compareExpressions answers with, as recorded from the real image. */
export function evaluationFeedback(options: {
	correct: boolean;
	responseLatex?: string | null;
	responseSimplified?: string | null;
}): EmulatorReply {
	return proxyResult(200, [
		{
			message: "",
			awardedPoints: options.correct ? 1 : 0,
			matchedCase: null,
			responseLatex: options.responseLatex ?? null,
			responseSimplified: options.responseSimplified ?? null,
			tags: options.correct
				? ["response = answer_TRUE", "response = answer_SAME_SYMBOLS_TRUE"]
				: ["response = answer_FALSE"],
		},
	]);
}

/** The preview answer compareExpressions gives for LaTeX read with `is_latex`. */
export function previewFeedback(latex: string, sympy: string): EmulatorReply {
	return proxyResult(200, [{ preSubmissionFeedback: { latex, sympy } }]);
}

/** A µEd error, as the image's handler wraps it. */
export function muEdError(statusCode: number, title: string, message: string, code: string): EmulatorReply {
	return proxyResult(statusCode, { title, message, code });
}

/** Whether an invocation is a preview (LaTeX read back as SymPy) rather than an evaluation. */
export function isPreview(invocation: RecordedInvocation): boolean {
	return invocation.muEd.preSubmissionFeedback?.enabled === true;
}

/** Starts a fake emulator on a free port of 127.0.0.1. */
export async function startFakeLambdaEmulator(handler: InvocationHandler): Promise<FakeLambdaEmulator> {
	const invocations: RecordedInvocation[] = [];
	let currentHandler = handler;
	const hanging = new Set<ServerResponse>();

	const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
		});
		request.on("end", () => {
			const text = Buffer.concat(chunks).toString("utf8");
			let event: ProxyEvent = {};
			let muEd: MuEdRequest = {};
			try {
				event = JSON.parse(text) as ProxyEvent;
				muEd = typeof event.body === "string" ? (JSON.parse(event.body) as MuEdRequest) : {};
			} catch {
				// Recorded as empty; the assertions on the request then fail.
			}
			const invocation: RecordedInvocation = {
				method: request.method ?? "",
				path: request.url ?? "",
				event,
				muEd,
			};
			invocations.push(invocation);
			if (invocation.method !== "POST" || invocation.path !== INVOCATIONS_PATH) {
				response.writeHead(404, { "Content-Type": "text/plain" });
				response.end("404 page not found");
				return;
			}
			const reply = currentHandler(invocation);
			if (reply === "hang") {
				hanging.add(response);
				response.on("close", () => {
					hanging.delete(response);
				});
				return;
			}
			response.writeHead(reply.httpStatus ?? 200, { "Content-Type": "application/json" });
			response.end(reply.rawBody);
		});
	});

	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address() as AddressInfo;

	return {
		url: `http://127.0.0.1:${address.port}`,
		invocations,
		answerWith(next) {
			currentHandler = next;
		},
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

/** A URL on 127.0.0.1 where nothing listens, so connecting is refused. */
export async function refusedUrl(): Promise<string> {
	const server = createServer();
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => {
		server.close(() => resolve());
	});
	return `http://127.0.0.1:${port}`;
}
