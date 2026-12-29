"use strict";

/*
 * A host for installed plugins, run in a process of its own by
 * tests/support/load-host.ts. It is CommonJS and finds its packages from the
 * API's folder, as the compiled API does, so what loads here loads there.
 * It reads its job from standard input and prints what happened as JSON.
 */

const { statSync } = require("node:fs");
const { createRequire } = require("node:module");
const { tmpdir } = require("node:os");
const { dirname } = require("node:path");
const { fileURLToPath } = require("node:url");

/** The mode of the folder directly under the temporary folder that holds a file, or null when none does. */
function privateFolderMode(file) {
	let folder = dirname(file);
	while (dirname(folder) !== folder) {
		if (dirname(folder) === tmpdir()) {
			return statSync(folder).mode & 0o777;
		}
		folder = dirname(folder);
	}
	return null;
}

/** What calling a function threw, or undefined. */
function thrownBy(call) {
	try {
		call();
	} catch (error) {
		return error;
	}
	return undefined;
}

async function main() {
	const chunks = [];
	for await (const chunk of process.stdin) {
		chunks.push(chunk);
	}
	const job = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	const hostRequire = createRequire(job.hostPackage);
	const { readArchive } = hostRequire("@engageed/plugin-archive");
	const { loadServerPlugin } = hostRequire("@engageed/plugin-archive/load");
	const sdk = hostRequire("@engageed/plugin-sdk");
	const serverSdk = hostRequire("@engageed/plugin-sdk/server");

	async function load(archiveInBase64) {
		try {
			const archive = await readArchive(Buffer.from(archiveInBase64, "base64"));
			const plugin = await loadServerPlugin(archive, job.trustedKeys);
			return {
				manifest: plugin.manifest,
				type: plugin.type,
				sharesAnswerError: thrownBy(() => plugin.server.validateAnswer({}, {})) instanceof sdk.AnswerError,
				sharesCheckerError: thrownBy(() => plugin.server.toStudentContent({})) instanceof serverSdk.CheckerRejectedError,
				registered: serverSdk.createServerRegistry([plugin]).plugins.length === 1,
			};
		} catch (error) {
			return { error: { name: error?.name, code: error?.code, message: error?.message } };
		}
	}

	const results = [];
	if (job.together) {
		results.push(...(await Promise.all(job.archives.map(load))));
	} else {
		for (const archive of job.archives) {
			results.push(await load(archive));
		}
	}
	const runs = (globalThis.engageedTestRuns ?? []).map(({ label, url }) => {
		const file = fileURLToPath(url);
		return { label, file, privateFolderMode: privateFolderMode(file) };
	});
	process.stdout.write(JSON.stringify({ results, runs }));
}

main().catch((error) => {
	process.stderr.write(`${error?.stack ?? error}\n`);
	process.exitCode = 1;
});
