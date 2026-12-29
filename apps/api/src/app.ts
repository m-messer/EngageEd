import express, { type Request, type Response, type Router } from "express";
import type { PluginHost } from "@engageed/plugin-host";
import type { HealthEndpointResponse } from "@engageed/shared";
import {
	createApiGuard,
	createRequireInstructor,
	requireJsonContentType,
	type SessionCookieOptions,
} from "./middleware/auth";
import { advertiseInstalledPlugins } from "./middleware/installed-plugins";
import { runOnOneSetOfPlugins } from "./middleware/plugins";
import { createOutageLog, errorHandler, notFound, type ErrorHandlerOptions } from "./middleware/errors";
import { createAuthRouter } from "./routes/auth";
import { servePluginFiles } from "./routes/plugin-files";
import type { AuthService } from "./services/auth";
import type { HealthCheck } from "./services/health";
import type { PluginFileReader } from "./services/plugin-files";

/** Marks a router with the path `createApp` mounted it on, for the route-audit test. */
export const MOUNT_PATH = Symbol("engageed.mountPath");

/**
 * An instructor-data router and where it goes, under `/api/`. Every route in
 * it is behind `requireInstructor`; use `instructorHandler` for typed
 * `req.instructor`.
 */
export type ApiRouter = { path: `/api/${string}`; router: Router };

export type AppDependencies = {
	/** Builds the `/health` report; see `createHealthCheck`. */
	health: HealthCheck;
	/** Single sign-on, sessions and the current instructor; see `createAuthService`. */
	auth: AuthService;
	/** The session cookie's attributes. */
	cookie: SessionCookieOptions;
	/** The routers of later features (collections, sessions, ...), all private. */
	routers?: ApiRouter[];
	/**
	 * Express's `trust proxy`: how `req.ip` is worked out behind a proxy.
	 * False (the default) uses the socket address and ignores X-Forwarded-For.
	 */
	trustProxy?: number | string | false;
	errors?: ErrorHandlerOptions;
	/**
	 * Runs each request on the plugins that are newest when it starts, until
	 * its response closes (ADR-016). Left out, the plugins never change.
	 */
	pluginHost?: Pick<PluginHost<unknown>, "run">;
	/**
	 * What browsers are told of the plugins installed while EngageEd runs
	 * (ADR-016). Left out, no response carries their digest and none of their
	 * files is served.
	 */
	installedPlugins?: {
		/** The digest of the request's plugins, which every `/api` response carries. */
		digest: () => string;
		/** Their browser files, served under `PLUGIN_FILES_PATH`. */
		files: PluginFileReader;
	};
};

function mount(app: express.Express, path: string, router: Router): void {
	Object.defineProperty(router, MOUNT_PATH, { value: path });
	app.use(path, router);
}

/**
 * Builds the Express app around the services it is given. Importing this
 * module opens no connections, so tests can pass in fakes.
 *
 * Everything under `/api` goes through, in order: the guard that signs the
 * request in (401) unless it is one of `PUBLIC_API_ROUTES`, then the JSON
 * Content-Type check for state-changing methods (415), then the body parser
 * (400 for malformed JSON). So a signed-out request to a private route is
 * refused before its body is looked at, while the public routes still get
 * their 415 and 400. Routers come after all three, so a route cannot be added
 * under `/api` without them. `pluginHost` comes before them all, so the
 * whole of a request, signing in included, is on one set of plugins, and then
 * the digest of those plugins is set on every `/api` response, so the guard's
 * 401 carries it too. The installed plugins' files are served after the three,
 * outside `/api` and before the body parser, so no request for one has its
 * body read.
 */
export function createApp({
	health,
	auth,
	cookie,
	routers = [],
	trustProxy = false,
	errors,
	pluginHost,
	installedPlugins,
}: AppDependencies) {
	// Tutorial for express: https://dev.to/wizdomtek/typescript-express-building-robust-apis-with-nodejs-1fln
	const app = express();
	app.set("trust proxy", trustProxy);
	// One throttle, so an outage is logged once a minute whichever route meets it.
	const outageLog = errors?.outageLog ?? createOutageLog(errors);
	app.disable("x-powered-by");

	if (pluginHost !== undefined) {
		app.use(runOnOneSetOfPlugins(pluginHost));
	}

	// Ahead of the guard, so whatever answers an /api request, its response carries the digest.
	if (installedPlugins !== undefined) {
		app.use("/api", advertiseInstalledPlugins(installedPlugins.digest));
	}

	// The guard first, so an unauthenticated body is never parsed; see above.
	app.use("/api", createApiGuard(createRequireInstructor(auth, cookie)));
	app.use("/api", requireJsonContentType);
	// Public and outside /api, ahead of the body parser, so no request for a file has its body read.
	if (installedPlugins !== undefined) {
		app.use(servePluginFiles(installedPlugins.files));
	}
	// Rejects a malformed body with 400 before any route sees it. Outside
	// /api it runs first, as it always has.
	app.use(express.json());

	app.get("/", (req: Request, res: Response) => {
		res.send("Hello, TypeScript Express!");
	});

	app.get("/health", async (req: Request, res: Response<HealthEndpointResponse>) => {
		const report = await health();
		res.status(report.healthy ? 200 : 503).json(report.body);
	});

	// Add API routers here or through `routers`, never above the lines before.
	mount(app, "/api/auth", createAuthRouter({ auth, cookie, log: errors?.log, outageLog }));
	for (const { path, router } of routers) {
		if (!path.startsWith("/api/")) {
			throw new Error(`createApp: router path ${path} is not under /api/`);
		}
		mount(app, path, router);
	}

	// These two must come last.
	app.use(notFound);
	app.use(errorHandler({ ...errors, outageLog }));

	return app;
}
