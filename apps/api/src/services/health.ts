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

/** A dependency went down (with the real failure) or came back. */
export type HealthChange =
	| { dependency: HealthDependency; state: "down"; error: unknown }
	| { dependency: HealthDependency; state: "up" };

export type HealthOptions = {
	/** How long a dependency gets to answer before it counts as unavailable. */
	timeoutMs?: number;
	/**
	 * Called when a dependency changes state, for the server log. It never
	 * reaches the client. `/health` is unauthenticated, so this fires on
	 * transitions only, never once per request.
	 */
	onChange?: (change: HealthChange) => void;
};

export type HealthReport =
	| { healthy: true; body: HealthOkResponse }
	| { healthy: false; body: HealthUnavailableResponse };

/** Probes every dependency and builds the `/health` response body. */
export type HealthCheck = () => Promise<HealthReport>;

export const DEFAULT_HEALTH_TIMEOUT_MS = 2000;

function logChange(change: HealthChange): void {
	if (change.state === "up") {
		console.log(`health: ${change.dependency} is available again`);
		return;
	}
	const reason = change.error instanceof Error ? change.error.message : String(change.error);
	console.error(`health: ${change.dependency} check failed: ${reason}`);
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

/**
 * Returns a health check that probes every dependency in parallel. It
 * remembers each dependency's last state (starting from "up") and reports
 * only the transitions to `onChange`.
 */
export function createHealthCheck(
	probes: HealthProbes,
	{ timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, onChange = logChange }: HealthOptions = {},
): HealthCheck {
	const dependencies = healthDependencySchema.options;
	const down = new Set<HealthDependency>();

	return async () => {
		const results = await Promise.all(
			dependencies.map(async (dependency) => {
				try {
					await probeWithin(probes[dependency], timeoutMs);
					if (down.delete(dependency)) {
						onChange({ dependency, state: "up" });
					}
					return true;
				} catch (error) {
					if (!down.has(dependency)) {
						down.add(dependency);
						onChange({ dependency, state: "down", error });
					}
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
	};
}
