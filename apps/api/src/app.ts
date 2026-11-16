import express, { type Request, type Response } from "express";
import type { HealthOkResponse, HealthUnavailableResponse } from "@engageed/shared";
import { checkHealth, type HealthOptions, type HealthProbes } from "./services/health";

export type AppDependencies = {
	health: {
		probes: HealthProbes;
		options?: HealthOptions;
	};
};

/**
 * Builds the Express app around the services it is given. Importing this
 * module opens no connections, so tests can pass in fakes.
 */
export function createApp({ health }: AppDependencies) {
	// Tutorial for express: https://dev.to/wizdomtek/typescript-express-building-robust-apis-with-nodejs-1fln
	const app = express();

	app.get("/", (req: Request, res: Response) => {
		res.send("Hello, TypeScript Express!");
	});

	app.get(
		"/health",
		async (req: Request, res: Response<HealthOkResponse | HealthUnavailableResponse>) => {
			const report = await checkHealth(health.probes, health.options);
			res.status(report.healthy ? 200 : 503).json(report.body);
		},
	);

	return app;
}
