/**
 * The running compose stack, as an operator reaches it: the plugins command
 * run in the api service (ADR-016), and the start times of the containers,
 * which show that nothing restarted.
 */

import { spawnSync } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { COMPOSE_FILES, COMPOSE_PROJECT, REPOSITORY_ROOT } from "../env.js";

export interface CommandResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

/** Runs a command and gives back its exit status and its output as text. */
export function run(command: string, args: readonly string[], input?: Buffer): CommandResult {
	const result = spawnSync(command, args, { cwd: REPOSITORY_ROOT, input, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
	const failedToStart = result.error === undefined ? "" : `${command} could not be run: ${result.error.message}`;
	return { status: result.status, stdout: result.stdout ?? "", stderr: `${result.stderr ?? ""}${failedToStart}` };
}

/** Runs `docker compose` against the stack under test. */
export function compose(args: readonly string[], input?: Buffer): CommandResult {
	const files = COMPOSE_FILES.flatMap((file) => ["-f", isAbsolute(file) ? file : resolve(REPOSITORY_ROOT, file)]);
	const project = COMPOSE_PROJECT === "" ? [] : ["-p", COMPOSE_PROJECT];
	return run("docker", ["compose", ...files, ...project, ...args], input);
}

/** Runs the plugins command in the api service, as `node dist/plugins.js <args>`, with `input` on its standard input. */
export function pluginsCommand(args: readonly string[], input?: Buffer): CommandResult {
	return compose(["exec", "-T", "api", "node", "dist/plugins.js", ...args], input);
}

/** What the api service has in an environment variable. */
export function apiEnvironment(name: string): CommandResult {
	return compose(["exec", "-T", "api", "printenv", name]);
}

/** Each running container of these services, by its id, with when it started. */
export function containerStarts(services: readonly string[]): Record<string, string> {
	const listed = compose(["ps", "-q", ...services]);
	if (listed.status !== 0) {
		throw new Error(`docker compose ps failed: ${listed.stderr.trim()}`);
	}
	const ids = listed.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
	if (ids.length === 0) {
		return {};
	}
	const inspected = run("docker", ["inspect", "--format", "{{.Id}} {{.State.StartedAt}}", ...ids]);
	if (inspected.status !== 0) {
		throw new Error(`docker inspect failed: ${inspected.stderr.trim()}`);
	}
	const starts: Record<string, string> = {};
	for (const line of inspected.stdout.split("\n")) {
		const [id, startedAt] = line.trim().split(" ");
		if (id !== undefined && id !== "" && startedAt !== undefined) {
			starts[id] = startedAt;
		}
	}
	return starts;
}
