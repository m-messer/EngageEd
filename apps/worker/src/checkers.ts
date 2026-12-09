import {
	type CheckerFacade,
	createCheckerFacade,
	createMathsExpressionChecker,
	createStackChecker,
} from "@engageed/checkers";
import type { Config } from "./config";

/**
 * The worker's checker facade (ADR-012): an adapter for each checked type,
 * at the URLs, over the transports and under the time limit of the worker's
 * configuration. A type without one fails as unavailable, and its answers
 * are stored as "could not check".
 */
export function createWorkerCheckerFacade(config: Config, log?: (message: string) => void): CheckerFacade {
	return createCheckerFacade({
		checkers: {
			mathsExpression: createMathsExpressionChecker({
				url: config.checkerMathsExpressionUrl,
				transport: config.checkerMathsExpressionTransport,
			}),
			stack: createStackChecker({ url: config.checkerStackUrl }),
		},
		timeoutMs: config.checkerTimeoutMs,
		log,
	});
}
