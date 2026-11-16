import {
	healthDependencySchema,
	type HealthChecks,
	type HealthDependency,
	type HealthOkResponse,
	type HealthUnavailableResponse,
} from "@engageed/shared";

/** Resolves when the dependency answers; rejects or never settles when it does not. */
export type HealthProbe = () => Promise<unknown>;

export type HealthProbes = Record<HealthDependency, HealthProbe>;

export type HealthOptions = {
	/** How long a dependency gets to answer before it counts as unavailable. */
	timeoutMs?: number;
	/** Receives the real failure for the server log. It never reaches the client. */
	onFailure?: (dependency: HealthDependency, error: unknown) => void;
};

export type HealthReport =
	| { healthy: true; body: HealthOkResponse }
	| { healthy: false; body: HealthUnavailableResponse };

export const DEFAULT_HEALTH_TIMEOUT_MS = 2000;

function logFailure(dependency: HealthDependency, error: unknown): void {
	const reason = error instanceof Error ? error.message : String(error);
	console.error(`health: ${dependency} check failed: ${reason}`);
}

async function probeWithin(probe: HealthProbe, timeoutMs: number): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs}ms`)), timeoutMs);
	});
	try {
		// Promise.resolve().then() also turns a probe that throws synchronously into a rejection.
		await Promise.race([Promise.resolve().then(probe), timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/** Probes every dependency in parallel and builds the `/health` response body. */
export async function checkHealth(
	probes: HealthProbes,
	{ timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, onFailure = logFailure }: HealthOptions = {},
): Promise<HealthReport> {
	const dependencies = healthDependencySchema.options;
	const results = await Promise.all(
		dependencies.map(async (dependency) => {
			try {
				await probeWithin(probes[dependency], timeoutMs);
				return true;
			} catch (error) {
				onFailure(dependency, error);
				return false;
			}
		}),
	);

	const failed = dependencies.filter((_dependency, index) => !results[index]);
	if (failed.length === 0) {
		return { healthy: true, body: { status: "ok", checks: { postgres: "ok", redis: "ok" } } };
	}

	const checks = Object.fromEntries(
		dependencies.map((dependency, index) => [dependency, results[index] ? "ok" : "unavailable"]),
	) as HealthChecks;
	return {
		healthy: false,
		body: {
			error: `Dependency unavailable: ${failed.join(", ")}`,
			status: "unavailable",
			checks,
		},
	};
}
