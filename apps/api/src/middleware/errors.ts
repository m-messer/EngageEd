import { STATUS_CODES } from "node:http";
import type { ErrorRequestHandler, RequestHandler } from "express";
import type { ErrorResponse } from "@engageed/shared";
import { DependencyUnavailableError } from "../services/errors";

/**
 * An error whose status, message and headers go to the client as they are.
 * Throw it (or pass it to `next`) from a handler for an expected failure.
 */
export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
		readonly headers: Record<string, string> = {},
	) {
		super(message);
		this.name = "ApiError";
	}
}

/** Answers any request no route matched. Mount after every route. */
export const notFound: RequestHandler = (_req, res) => {
	res.status(404).json({ error: "Not found" } satisfies ErrorResponse);
};

/**
 * Fixed messages for the client errors that Express's body parser raises,
 * keyed by its `type`. Any other client error gets the standard reason phrase.
 */
const BODY_PARSER_MESSAGES: Record<string, string> = {
	"entity.parse.failed": "Malformed JSON body",
	"entity.too.large": "Request body too large",
	"encoding.unsupported": "Unsupported content encoding",
	"charset.unsupported": "Unsupported charset",
	"request.aborted": "Request aborted",
};

type HttpError = { status?: unknown; statusCode?: unknown; type?: unknown; expose?: unknown };

/** The 4xx status of an error raised by Express or its middleware, if it has one. */
function clientErrorStatus(error: unknown): number | undefined {
	if (typeof error !== "object" || error === null) {
		return undefined;
	}
	const { status, statusCode, expose } = error as HttpError;
	const code = typeof status === "number" ? status : statusCode;
	// http-errors marks client errors with expose: true; anything else is ours.
	if (typeof code === "number" && code >= 400 && code < 500 && expose === true) {
		return code;
	}
	return undefined;
}

export type ErrorHandlerOptions = {
	/** Receives the real error of every 5xx for the server log. It never reaches the client. */
	log?: (error: unknown) => void;
};

function logError(error: unknown): void {
	console.error("Unhandled error:", error);
}

/**
 * Turns anything thrown or passed to `next` into `{ error }` JSON. An
 * `ApiError` goes out as it is; an unavailable dependency is a 503 with a
 * generic message; client errors raised by middleware keep their status with
 * a fixed message; every other error is a 500 with a generic message. The
 * detail of 503s and 500s is logged only.
 * Mount last.
 */
export function errorHandler({ log = logError }: ErrorHandlerOptions = {}): ErrorRequestHandler {
	return (error, _req, res, next) => {
		if (res.headersSent) {
			// Too late for a JSON body; Express's default handler closes the connection.
			next(error);
			return;
		}
		if (error instanceof ApiError) {
			res.set(error.headers).status(error.status).json({ error: error.message } satisfies ErrorResponse);
			return;
		}
		if (error instanceof DependencyUnavailableError) {
			log(error);
			res.status(503).json({ error: "Service temporarily unavailable. Try again shortly." } satisfies ErrorResponse);
			return;
		}
		const status = clientErrorStatus(error);
		if (status !== undefined) {
			const type = (error as HttpError).type;
			const message =
				(typeof type === "string" ? BODY_PARSER_MESSAGES[type] : undefined) ??
				STATUS_CODES[status] ??
				"Bad request";
			res.status(status).json({ error: message } satisfies ErrorResponse);
			return;
		}
		log(error);
		res.status(500).json({ error: "Internal server error" } satisfies ErrorResponse);
	};
}
