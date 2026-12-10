import { type CheckerFacade, createCheckerFacade, createMathsExpressionChecker, createStackChecker } from "@engageed/checkers";
import type { Config } from "./config";

/**
 * The API's checker facade (ADR-012): an adapter for each checked type, at
 * the URLs and under the time limit of the API's configuration. The API
 * calls it only when an instructor saves a question of a checked type
 * (ADR-013).
 */
export function createApiCheckerFacade(config: Config, log?: (message: string) => void): CheckerFacade {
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

/**
 * The facade of the preview route (ADR-014): the maths expression adapter
 * reaches the pool kept for previews, at its own URL and transport, and the
 * STACK adapter the same STACK API as the authoring facade. Only the preview
 * route uses it.
 */
export function createApiPreviewCheckerFacade(config: Config, log?: (message: string) => void): CheckerFacade {
	return createCheckerFacade({
		checkers: {
			mathsExpression: createMathsExpressionChecker({
				url: config.checkerMathsExpressionPreviewUrl,
				transport: config.checkerMathsExpressionPreviewTransport,
			}),
			stack: createStackChecker({ url: config.checkerStackUrl }),
		},
		timeoutMs: config.checkerTimeoutMs,
		log,
	});
}
