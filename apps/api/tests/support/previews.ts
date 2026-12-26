import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";
import type { PreviewAnswerResponse } from "@engageed/shared";
import { type schema } from "@engageed/db";
import {
	type CheckerFacade,
	createCheckerFacade,
} from "@engageed/checkers";
import type { MathsExpressionCheckSettings } from "@engageed/plugin-maths-expression/server";
import type { StackCheckSettings } from "@engageed/plugin-stack/server";
import { createFakeChecker, type FakeChecker, type FakeCheckerBehaviour } from "@engageed/checkers/testing";
import type { ParticipantClaims } from "../../src/services/participant-tokens";
import type { Config } from "../../src/config";
import { TEST_CHECKER_TIMEOUT_MS } from "./checkers";

/*
 * F13 "parse preview", API slice: the seams the acceptance tests build the
 * API from. The implementation must export exactly these (names and shapes):
 *
 *   // apps/api/src/services/answer-preview.ts
 *   export function createAnswerPreviewService(options: {
 *     db: NodePgDatabase<typeof schema>;
 *     checkers: CheckerFacade;   // the preview facade, never the authoring one
 *     redis: Redis;              // a request connection, for the cache
 *     log?: (message: string) => void;
 *   }): AnswerPreviewService;
 *   export type AnswerPreviewService = {
 *     // Throws ParticipantNotFoundError, QuestionClosedError (services/responses.ts)
 *     // or PreviewNotSupportedError; answers `read`, `unreadable` or `unchecked`.
 *     preview(claims: ParticipantClaims, questionId: string, latex: string): Promise<PreviewAnswerResponse>;
 *   };
 *   export class PreviewNotSupportedError extends Error {}   // F14: was PreviewNotMathsError (ADR-014, amended by ADR-015)
 *
 *   // apps/api/src/checkers.ts
 *   export function createApiPreviewCheckerFacade(config: Config, log?: (message: string) => void): CheckerFacade;
 *
 *   // apps/api/src/routes/participants.ts: createParticipantsRouter also takes
 *   //   answerPreviews: AnswerPreviewService
 *   //   limits.previewMaxPerParticipant, limits.previewWindowSeconds
 *   // and serves POST /me/preview. The rate limit's key is
 *   // `${keyPrefix}preview:participant:<participantId>`.
 *
 * Loaded dynamically so that, before the modules exist, each test fails on
 * the behaviour it checks rather than the whole file failing to import.
 */

export type AnswerPreviewService = {
	preview(claims: ParticipantClaims, questionId: string, latex: string): Promise<PreviewAnswerResponse>;
};

export type AnswerPreviewServiceOptions = {
	db: NodePgDatabase<typeof schema>;
	checkers: CheckerFacade;
	redis: Redis;
	log?: (message: string) => void;
};

export type PreviewSeams = {
	createAnswerPreviewService(options: AnswerPreviewServiceOptions): AnswerPreviewService;
	createApiPreviewCheckerFacade(config: Config, log?: (message: string) => void): CheckerFacade;
	PreviewNotSupportedError: new (...args: never[]) => Error;
};

const loadErrors: Record<string, string> = {};

async function load(path: string): Promise<Record<string, unknown>> {
	try {
		return (await import(/* @vite-ignore */ path)) as Record<string, unknown>;
	} catch (error) {
		loadErrors[path] = String(error);
		return {};
	}
}

function pick<T>(module: Record<string, unknown>, name: string, path: string, fallback: T): T {
	if (typeof module[name] === "function") {
		return module[name] as T;
	}
	loadErrors[`${path}#${name}`] ??= `${path} does not export ${name}`;
	return fallback;
}

const SERVICE_PATH = "../../src/services/answer-preview";
const CHECKERS_PATH = "../../src/checkers";

/** A class no error is an instance of, until the real one exists. */
class MissingPreviewNotSupportedError extends Error {}

/** The F13 seams, or stand-ins that fail when used for any that do not exist yet. */
export async function loadPreviewSeams(): Promise<PreviewSeams> {
	const [service, checkers] = await Promise.all([load(SERVICE_PATH), load(CHECKERS_PATH)]);
	const missing = (name: string) => () => {
		throw new Error(`${name} is not implemented yet`);
	};
	return {
		createAnswerPreviewService: pick(service, "createAnswerPreviewService", SERVICE_PATH, () => ({
			preview: () => Promise.reject(new Error("createAnswerPreviewService is not implemented yet")),
		})),
		createApiPreviewCheckerFacade: pick(checkers, "createApiPreviewCheckerFacade", CHECKERS_PATH, missing("createApiPreviewCheckerFacade")),
		PreviewNotSupportedError: pick(service, "PreviewNotSupportedError", SERVICE_PATH, MissingPreviewNotSupportedError),
	};
}

export function previewSeamProblems(): string[] {
	return Object.entries(loadErrors).map(([where, why]) => `${where}: ${why}`);
}

type MathsSettings = MathsExpressionCheckSettings;
type StackSettings = StackCheckSettings;

export type PreviewBehaviours = {
	"io.github.m-messer.engageed.maths-expression"?: FakeCheckerBehaviour;
	"io.github.m-messer.engageed.stack"?: FakeCheckerBehaviour;
};

export type PreviewFacade = {
	/** The real facade over the fakes, as the preview route is given it. */
	facade: CheckerFacade;
	/** Replaces both fakes, and so forgets their calls. */
	use(behaviours?: PreviewBehaviours): void;
	/** The maths expression fake as it now is. */
	maths(): FakeChecker<MathsSettings>;
	/** The STACK fake as it now is. */
	stack(): FakeChecker<StackSettings>;
	/** Every `preview` either fake has received since the last `use`. */
	previewCount(): number;
	/** Every `check` and `equivalent` either fake has received since the last `use`. */
	checkCount(): number;
};

/**
 * A preview facade for the route: the real facade (so its time limit and
 * error mapping apply) over fake checkers that record their calls, and that a
 * test can swap between requests.
 */
export function createPreviewFacade(timeoutMs = TEST_CHECKER_TIMEOUT_MS): PreviewFacade {
	let maths = createFakeChecker<MathsSettings>({ mode: "answer" });
	let stack = createFakeChecker<StackSettings>({ mode: "answer" });
	const build = () =>
		createCheckerFacade({ checkers: { "io.github.m-messer.engageed.maths-expression": maths, "io.github.m-messer.engageed.stack": stack }, timeoutMs, log: () => undefined });
	let current = build();
	return {
		facade: {
			check: (type, checkRequest) => current.check(type, checkRequest),
			equivalent: (type, first, second, settings) => current.equivalent(type, first, second, settings),
			preview: (type, latex, settings) => current.preview(type, latex, settings),
			has: (type) => current.has(type),
		},
		use(behaviours = {}) {
			maths = createFakeChecker<MathsSettings>(behaviours["io.github.m-messer.engageed.maths-expression"] ?? { mode: "answer" });
			stack = createFakeChecker<StackSettings>(behaviours["io.github.m-messer.engageed.stack"] ?? { mode: "answer" });
			current = build();
		},
		maths: () => maths,
		stack: () => stack,
		previewCount: () => maths.calls.preview.length + stack.calls.preview.length,
		checkCount: () =>
			maths.calls.check.length + maths.calls.equivalent.length + stack.calls.check.length + stack.calls.equivalent.length,
	};
}

/** A facade that answers as `inner` does and counts the previews asked of it. */
export function countingPreviews(inner: CheckerFacade): { facade: CheckerFacade; previews(): number } {
	let previews = 0;
	return {
		facade: {
			check: (type, checkRequest) => inner.check(type, checkRequest),
			equivalent: (type, first, second, settings) => inner.equivalent(type, first, second, settings),
			preview: (type, latex, settings) => {
				previews += 1;
				return inner.preview(type, latex, settings);
			},
			has: (type) => inner.has(type),
		},
		previews: () => previews,
	};
}

/** A Valkey connection whose every command fails, as an outage of the cache would. */
export function brokenRedis(): Redis {
	return new Proxy(
		{},
		{
			get: (_target, property) => (property === "then" ? undefined : () => Promise.reject(new Error("valkey is down"))),
		},
	) as Redis;
}
