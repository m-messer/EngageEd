import { relative, resolve, sep } from "node:path";

/*
 * The logical databases of the test Valkey that live specs keep to, one each,
 * in every workspace. Vitest runs spec files in parallel, so two specs on one
 * database would consume each other's jobs and flush each other's keys. A
 * spec not listed here uses database 0, which it shares, so it must neither
 * run a worker nor flush. tests/spec/valkey-databases.spec.ts holds every
 * number to one spec and every spec that picks a database to this list.
 */

/** Each spec's database, by the spec's path from the repository's root. */
export const VALKEY_DATABASES = {
	"apps/api/tests/spec/acceptance/live-install-servers.live.spec.ts": 11,
	"apps/api/tests/spec/acceptance/live-install-files.live.spec.ts": 13,
	"apps/api/tests/spec/acceptance/live-install-checker-settings.live.spec.ts": 14,
	"apps/worker/tests/spec/worker.failures.live.spec.ts": 10,
	"apps/worker/tests/spec/acceptance/live-install.live.spec.ts": 12,
	"apps/worker/tests/spec/acceptance/live-install-checker-settings.live.spec.ts": 7,
	"apps/worker/tests/spec/results.live.spec.ts": 15,
	"apps/worker/tests/spec/evaluate.live.spec.ts": 9,
	"apps/worker/tests/spec/results.reset.live.spec.ts": 8,
} as const satisfies Record<string, number>;

/** The repository's root, which the list's paths start from. */
export const REPOSITORY_ROOT = resolve(import.meta.dirname, "../../../..");

/** The database of the spec in this file, which a spec passes as `import.meta.filename`. Throws for a spec the list leaves out. */
export function valkeyDatabaseOf(specFile: string): number {
	const path = relative(REPOSITORY_ROOT, specFile).split(sep).join("/");
	const databases: Readonly<Record<string, number>> = VALKEY_DATABASES;
	if (!Object.keys(databases).includes(path)) {
		throw new Error(`${path} has no Valkey database of its own. Give it one in apps/api/tests/support/valkey-databases.ts.`);
	}
	return databases[path];
}
