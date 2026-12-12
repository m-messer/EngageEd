import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** A URL on 127.0.0.1 where nothing listens, so connecting is refused. */
export async function refusedUrl(): Promise<string> {
	const server = createServer();
	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = server.address() as AddressInfo;
	await new Promise<void>((resolve) => {
		server.close(() => resolve());
	});
	return `http://127.0.0.1:${port}`;
}
