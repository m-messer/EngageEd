import express, { type Request, type Response } from "express";
import type { HealthEndpointResponse } from "@engageed/shared";
import { createRequireInstructor, type SessionCookieOptions } from "./middleware/auth";
import { errorHandler, notFound, type ErrorHandlerOptions } from "./middleware/errors";
import { createAuthRouter } from "./routes/auth";
import type { AuthService } from "./services/auth";
import type { HealthCheck } from "./services/health";

export type AppDependencies = {
	/** Builds the `/health` report; see `createHealthCheck`. */
	health: HealthCheck;
	/** Sign-in, sessions and the current instructor; see `createAuthService`. */
	auth: AuthService;
	/** The session cookie's attributes. */
	cookie: SessionCookieOptions;
	/**
	 * Express's `trust proxy`: how `req.ip` is worked out behind a proxy.
	 * False (the default) uses the socket address and ignores X-Forwarded-For.
	 */
	trustProxy?: number | string | false;
	errors?: ErrorHandlerOptions;
};

/**
 * Builds the Express app around the services it is given. Importing this
 * module opens no connections, so tests can pass in fakes.
 */
export function createApp({ health, auth, cookie, trustProxy = false, errors }: AppDependencies) {
	// Tutorial for express: https://dev.to/wizdomtek/typescript-express-building-robust-apis-with-nodejs-1fln
	const app = express();
	app.set("trust proxy", trustProxy);
	app.disable("x-powered-by");

	// Rejects a malformed body with 400 before any route sees it.
	app.use(express.json());

	// Every route on instructor data goes through this; pass it to their routers.
	const requireInstructor = createRequireInstructor(auth, cookie);

	app.get("/", (req: Request, res: Response) => {
		res.send("Hello, TypeScript Express!");
	});

	app.get("/health", async (req: Request, res: Response<HealthEndpointResponse>) => {
		const report = await health();
		res.status(report.healthy ? 200 : 503).json(report.body);
	});

	app.use("/api/auth", createAuthRouter({ auth, cookie, requireInstructor }));

	// Add routes above this line: these two must come last.
	app.use(notFound);
	app.use(errorHandler(errors));

	return app;
}
