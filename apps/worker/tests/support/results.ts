import type { createResultsCounters, createResultsDatabase, createResultsProcessor } from "../../src/results";
import type { startWorker } from "../../src/worker";

export type { ResultsCounters, ResultsDatabase, ResultsEmit, ResultsProcessorDeps, StoredQuestion } from "../../src/results";
export type { WorkerConnection } from "../../src/worker";

/*
 * F8 "responses", worker slice: loads the seams the acceptance tests build the
 * worker from (ADR-009). The seams are the processor, the database reads and
 * the Valkey counters in src/results.ts, and startWorker in src/worker.ts; the
 * acceptance criteria say what each must do. Their types come from the
 * modules themselves, which TypeScript erases, so they cost no import at run
 * time. The modules are loaded dynamically so that, before they exist, each
 * test fails on the behaviour it checks rather than the whole file failing to
 * import.
 */

export type StartedWorker = ReturnType<typeof startWorker>;

export type ResultsSeams = {
	createResultsProcessor: typeof createResultsProcessor;
	createResultsDatabase: typeof createResultsDatabase;
	createResultsCounters: typeof createResultsCounters;
	startWorker: typeof startWorker;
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
	loadErrors[`${path}#${name}`] ??= `${path} does not export a function ${name}`;
	return fallback;
}

const RESULTS_PATH = "../../src/results";
const WORKER_PATH = "../../src/worker";

const missing = (name: string) => () => {
	throw new Error(`${RESULTS_PATH} does not export ${name} yet`);
};

/** The F8 seams, or stand-ins that do nothing for any that do not exist yet. */
export async function loadResultsSeams(): Promise<ResultsSeams> {
	const [results, worker] = await Promise.all([load(RESULTS_PATH), load(WORKER_PATH)]);
	return {
		// A processor that does nothing: every test then fails on what it expected to happen.
		createResultsProcessor: pick(results, "createResultsProcessor", RESULTS_PATH, () => async () => undefined),
		createResultsDatabase: pick(results, "createResultsDatabase", RESULTS_PATH, missing("createResultsDatabase")),
		createResultsCounters: pick(results, "createResultsCounters", RESULTS_PATH, missing("createResultsCounters")),
		startWorker: pick(worker, "startWorker", WORKER_PATH, missing("startWorker")),
	};
}

/** Why each seam did not load, for one clear failure instead of many puzzling ones. */
export function resultsSeamProblems(): string[] {
	return Object.entries(loadErrors).map(([where, why]) => `${where}: ${why}`);
}
