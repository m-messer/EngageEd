import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { schema } from "@engageed/db";
import type { ServerRegistry } from "./plugins";
import type { ResultsQueue } from "../../src/services/results-queue";

/*
 * F19 "presenter view", slice screen (ADR-017): the seam the acceptance tests
 * build the projector's screen from. The implementation must export exactly
 * this name and shape, because the tests wire the app the way src/index.ts
 * will, and slice presenter-api reuses the service for the paired projector's
 * screen.
 *
 * The module apps/api/src/services/presenter-screen.ts exports a function
 * createPresenterScreenService, called with the database and the options
 * below, which returns a service whose screen method takes the session's id
 * and the scope the caller has already authorised, and resolves with the
 * screen as `presenterScreenSchema` parses it, or undefined when the scope
 * holds no such session (another instructor's, an unknown id, or one that is
 * not even a UUID). The sessions router takes the service as the option
 * `screens`, beside the options it takes today, and serves
 * GET /:sessionId/screen from it.
 *
 * The module is loaded dynamically so that, before it exists, each test
 * fails on the behaviour it checks (a 404 from a route that is not there)
 * rather than the whole file failing to import; `presenterScreenSeamProblems`
 * says why it did not load.
 */

type Database = NodePgDatabase<typeof schema>;

/** What the caller has already checked: the signed-in instructor who owns the session. */
export type PresenterScreenScope = { ownerId: string };

export type PresenterScreenServiceOptions = {
	/** The installed plugins. */
	registry: ServerRegistry;
	/** The results' version (ADR-009), as the results route reads it. */
	resultsQueue: ResultsQueue;
	/** Receives a line naming the plugin, never the content, when a plugin's student content is refused. */
	log: (message: string) => void;
};

export type PresenterScreenService = {
	screen(sessionId: string, scope: PresenterScreenScope): Promise<unknown>;
};

export type CreatePresenterScreenService = (db: Database, options: PresenterScreenServiceOptions) => PresenterScreenService;

const SCREEN_PATH = "../../src/services/presenter-screen";
const SCREEN_FACTORY = "createPresenterScreenService";

const loadErrors: string[] = [];

/** The factory, or undefined (with the reason kept) when the module or the export is missing. */
export async function loadPresenterScreenSeam(): Promise<CreatePresenterScreenService | undefined> {
	let loaded: Record<string, unknown>;
	try {
		loaded = (await import(/* @vite-ignore */ SCREEN_PATH)) as Record<string, unknown>;
	} catch (error) {
		loadErrors.push(`${SCREEN_PATH}: ${String(error)}`);
		return undefined;
	}
	const factory = loaded[SCREEN_FACTORY];
	if (typeof factory !== "function") {
		loadErrors.push(`${SCREEN_PATH} does not export a function ${SCREEN_FACTORY}`);
		return undefined;
	}
	return factory as CreatePresenterScreenService;
}

/** Why the seam did not load, if it did not. */
export function presenterScreenSeamProblems(): string[] {
	return [...loadErrors];
}

/**
 * The sessions router's extra options for `createPluginApp`: the screen
 * service as `screens`, built over the app's database, registry, results
 * counter and log; none when the seam did not load.
 */
export function screensOption(create: CreatePresenterScreenService | undefined) {
	return (shared: PresenterScreenServiceOptions & { db: Database }) =>
		create === undefined ? {} : { screens: create(shared.db, { registry: shared.registry, resultsQueue: shared.resultsQueue, log: shared.log }) };
}
