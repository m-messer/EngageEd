import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { archiveOf, manifestOf, type PluginSource, type Publisher, type TestArchive } from "./plugin-archives";

/*
 * F15, slice checker-settings: a plugin whose checker is a server reached by
 * a URL from its settings, and such a server for a test to run (ADR-016). The
 * plugin sends the server the options it was made with, so a test can tell
 * which settings reached it.
 */

/** The keys the plugin's checker options declare. */
export const CHECKER_OPTION_KEYS = ["URL", "LABEL", "TOKEN"] as const;

/** The host the fake checkers listen on, which a test allows in PLUGIN_CHECKER_HOSTS. */
export const FAKE_CHECKER_HOST = "127.0.0.1";

/** What a fake checker was sent: what the plugin asked, and the options its checker was made with. */
export type CheckerCall = { kind: string; options: Record<string, unknown> };

export type FakeChecker = {
	/** Where the plugin reaches it. */
	url: string;
	/** What it answers a check's canonical with, so a test can tell which checker checked. */
	name: string;
	calls: CheckerCall[];
	close: () => Promise<void>;
};

async function bodyOf(request: IncomingMessage): Promise<string> {
	const chunks: Uint8Array[] = [];
	for await (const chunk of request) {
		chunks.push(chunk as Uint8Array);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** Starts a checker that finds every answer correct, reading it back as its name. */
export async function startFakeChecker(name: string): Promise<FakeChecker> {
	const calls: CheckerCall[] = [];
	const server = createServer((request: IncomingMessage, response: ServerResponse) => {
		void bodyOf(request).then((text) => {
			let call: CheckerCall;
			try {
				call = JSON.parse(text) as CheckerCall;
			} catch {
				response.writeHead(400).end();
				return;
			}
			calls.push(call);
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ correct: true, canonical: name }));
		});
	});
	await new Promise<void>((listening) => server.listen(0, FAKE_CHECKER_HOST, listening));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://${FAKE_CHECKER_HOST}:${port}/check`,
		name,
		calls,
		close: () => new Promise((closed) => server.close(() => closed())),
	};
}

/** The checker part's code: it calls the server at its URL option for each check, with the options it was made with. */
const CALLS_ITS_SERVER = `
	const call = async (kind) => {
		const answered = await fetch(options.URL, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ kind, options }),
		});
		if (!answered.ok) {
			throw new Error("The checker answered " + answered.status);
		}
		return answered.json();
	};
	return {
		check: async () => {
			const { correct, canonical } = await call("check");
			return { correct, canonical };
		},
		equivalent: async () => true,
	};
`;

/** An archive of a plugin whose checker, named TICK, calls the server its URL setting names. */
export function serverCheckedArchive(
	id: string,
	publisher: Publisher,
	{ version = "1.0.0", ...changes }: Partial<PluginSource> & { version?: string } = {},
): Promise<TestArchive> {
	return archiveOf(
		{ manifest: manifestOf(id, version), envName: "TICK", optionKeys: CHECKER_OPTION_KEYS, createChecker: CALLS_ITS_SERVER, ...changes },
		publisher,
	);
}

/** The arguments that give a plugin these checker settings on the command line. */
export function checkerArguments(settings: Readonly<Record<string, string>>): string[] {
	return Object.entries(settings).flatMap(([key, value]) => ["--checker", `${key}=${value}`]);
}
