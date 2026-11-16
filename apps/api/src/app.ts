import express, { type Request, type Response } from "express";
import type { HealthEndpointResponse } from "@engageed/shared";
import { errorHandler, notFound, type ErrorHandlerOptions } from "./middleware/errors";
import type { HealthCheck } from "./services/health";

export type AppDependencies = {
	/** Builds the `/health` report; see `createHealthCheck`. */
	health: HealthCheck;
	errors?: ErrorHandlerOptions;
};

/**
 * Builds the Express app around the services it is given. Importing this
 * module opens no connections, so tests can pass in fakes.
 */
export function createApp({ health, errors }: AppDependencies) {
	// Tutorial for express: https://dev.to/wizdomtek/typescript-express-building-robust-apis-with-nodejs-1fln
	const app = express();

	// Rejects a malformed body with 400 before any route sees it.
	app.use(express.json());

	app.get("/", (req: Request, res: Response) => {
		res.send("Hello, TypeScript Express!");
	});

	app.get("/health", async (req: Request, res: Response<HealthEndpointResponse>) => {
		const report = await health();
		res.status(report.healthy ? 200 : 503).json(report.body);
	});

	// Add routes above this line: these two must come last.
	app.use(notFound);
	app.use(errorHandler(errors));

	return app;
}
