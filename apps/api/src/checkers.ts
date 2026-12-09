import { type CheckerFacade, createCheckerFacade, createMathsExpressionChecker } from "@engageed/checkers";
import type { Config } from "./config";

/**
 * The API's checker facade (ADR-012): an adapter for each checked type with
 * a backend so far, at the URLs and under the time limit of the API's
 * configuration. The API calls it only when an instructor saves a question
 * of a checked type (ADR-013), where a type without an adapter answers 503.
 */
export function createApiCheckerFacade(config: Config, log?: (message: string) => void): CheckerFacade {
	return createCheckerFacade({
		checkers: {
			mathsExpression: createMathsExpressionChecker({
				url: config.checkerMathsExpressionUrl,
				transport: config.checkerMathsExpressionTransport,
			}),
		},
		timeoutMs: config.checkerTimeoutMs,
		log,
	});
}
