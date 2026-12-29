import { STATUS_CODES } from "node:http";
import type { ErrorRequestHandler, RequestHandler } from "express";
import { type ErrorResponse, QUESTION_NEEDS_NEWER_PLUGIN } from "@engageed/shared";
import { DependencyUnavailableError } from "../services/errors";
import { StoredQuestionNeedsNewerPluginError } from "../services/questions";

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

/**
 * The only fields logged besides name, message and stack: short identifiers.
 * An allow-list, so `params`, `query`, `detail` (Postgres repeats row values
 * there) and anything a library adds later stay out.
 */
const LOGGED_FIELDS = ["code", "constraint", "table", "column", "dependency"] as const;

function safeMessage(error: Record<string, unknown>): string {
	const message = typeof error.message === "string" ? error.message : "";
	// Drizzle's DrizzleQueryError: "Failed query: <sql>\nparams: <values>".
	if ("params" in error || message.startsWith("Failed query")) {
		return "Failed query (query and parameters withheld)";
	}
	return message;
}

/**
 * The text logged for a failed request: each error in the `cause` chain as
 * "Name: message [code=..., constraint=...]" plus its stack frames. It never
 * includes a query, its parameters, Postgres's `detail` (which repeats row
 * values) or any other field, so an identity provider subject or an email in
 * a failed query cannot reach the log, however deeply it is nested.
 */
export function describeErrorForLog(error: unknown): string {
	const lines: string[] = [];
	const seen = new Set<unknown>();
	let current = error;
	for (let depth = 0; current !== undefined && current !== null && depth < 5 && !seen.has(current); depth++) {
		seen.add(current);
		const prefix = depth === 0 ? "" : "Caused by: ";
		if (typeof current !== "object") {
			lines.push(`${prefix}${typeof current === "string" ? current : String(current)}`);
			break;
		}
		const fields = current as Record<string, unknown>;
		const name = typeof fields.name === "string" ? fields.name : "Error";
		const extras = LOGGED_FIELDS.filter((key) => typeof fields[key] === "string").map(
			(key) => `${key}=${fields[key] as string}`,
		);
		lines.push(`${prefix}${name}: ${safeMessage(fields)}${extras.length > 0 ? ` [${extras.join(", ")}]` : ""}`);
		if (typeof fields.stack === "string") {
			lines.push(...fields.stack.split("\n").filter((line) => /^\s+at /.test(line)));
		}
		current = fields.cause;
	}
	return lines.join("\n");
}

/** The first line of `describeErrorForLog`: no stack. */
function summary(error: unknown): string {
	return describeErrorForLog(error).split("\n")[0];
}

/** How often an outage of one dependency is logged, at most. */
export const OUTAGE_LOG_INTERVAL_MS = 60_000;

export type ErrorHandlerOptions = {
	/**
	 * Receives a line for the server log for every 500 (from
	 * `describeErrorForLog`, so it is already scrubbed) and, at most once a
	 * minute per dependency, for 503s. It never reaches the client.
	 */
	log?: (message: string) => void;
	/** The clock for the outage log throttle. Tests pass their own. */
	now?: () => number;
	/**
	 * The outage throttle to share with other code that reports outages
	 * (`createApp` passes one to the sign-in routes too). Made from `log` and
	 * `now` when not given.
	 */
	outageLog?: OutageLog;
};

/** Logs that a dependency is unavailable, at most once a minute per dependency. */
export type OutageLog = (error: DependencyUnavailableError, context?: string) => void;

function logError(message: string): void {
	console.error(message);
}

/**
 * A throttled outage logger: the first unavailable error for a dependency
 * logs one summary line (no stack), and further ones for that dependency
 * within `OUTAGE_LOG_INTERVAL_MS` are dropped.
 */
export function createOutageLog({ log = logError, now = Date.now }: ErrorHandlerOptions = {}): OutageLog {
	const lastOutageLog = new Map<string, number>();
	return (error, context = "answering 503") => {
		const last = lastOutageLog.get(error.dependency);
		if (last !== undefined && now() - last < OUTAGE_LOG_INTERVAL_MS) {
			return;
		}
		lastOutageLog.set(error.dependency, now());
		log(
			`${error.dependency} unavailable, ${context} (logged at most once a minute): ${summary(error.cause ?? error)}`,
		);
	};
}

/**
 * Turns anything thrown or passed to `next` into `{ error }` JSON. An
 * `ApiError` goes out as it is; an unavailable dependency is a 503 with a
 * generic message; a question whose content needs a newer plugin, which any
 * route that reads one may meet (ADR-016), is a 409; client errors raised by middleware keep their status with
 * a fixed message; every other error is a 500 with a generic message. The
 * detail of 503s and 500s is logged only, scrubbed.
 * Mount last.
 */
export function errorHandler(options: ErrorHandlerOptions = {}): ErrorRequestHandler {
	const log = options.log ?? logError;
	const logOutage = options.outageLog ?? createOutageLog(options);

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
			logOutage(error);
			res.status(503).json({ error: "Service temporarily unavailable. Try again shortly." } satisfies ErrorResponse);
			return;
		}
		if (error instanceof StoredQuestionNeedsNewerPluginError) {
			res.status(409).json({ error: QUESTION_NEEDS_NEWER_PLUGIN } satisfies ErrorResponse);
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
		log(`Request failed: ${describeErrorForLog(error)}`);
		res.status(500).json({ error: "Internal server error" } satisfies ErrorResponse);
	};
}
