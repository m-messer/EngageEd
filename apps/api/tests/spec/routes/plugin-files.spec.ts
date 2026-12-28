import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { PLUGIN_FILES_PATH, pluginFilePath } from "@engageed/shared";
import { DependencyUnavailableError } from "../../../src/services/errors";
import type { PluginFileReader, PluginFileRequest } from "../../../src/services/plugin-files";
import { createTestApp } from "../../support/auth";

// F15, slice host-modules (ADR-016): installed plugins' browser files, served
// outside /api to anyone at the path `pluginFilePath` gives, and cached for
// good, as a version's files never change. Anything else is the app's
// ordinary 404.

const TICK = { id: "org.example.tick", version: "2.0.0+build.5", hash: "0123456789abcdef" };
const WEB = new TextEncoder().encode("export default {};\n");

function appServing(file: PluginFileReader["file"]) {
	const files = { file: vi.fn(file) };
	const { app } = createTestApp({ installedPlugins: { digest: () => "digest-1", files } });
	return { app, files };
}

function servingWeb() {
	return appServing(async ({ name }) => (name === "web.mjs" ? { contents: WEB, contentType: "text/javascript; charset=utf-8" } : undefined));
}

describe(`GET ${PLUGIN_FILES_PATH}/<id>/<version>/<hash>/<file>`, () => {
	it("serves the file the path names, cached for good, as the type it is, without a sign-in", async () => {
		const { app, files } = servingWeb();

		const res = await request(app).get(pluginFilePath(TICK, "web.mjs"));

		expect(res.status).toBe(200);
		expect(res.text).toBe("export default {};\n");
		expect(res.headers["content-type"]).toBe("text/javascript; charset=utf-8");
		expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
		expect(files.file).toHaveBeenCalledWith({ ...TICK, name: "web.mjs" } satisfies PluginFileRequest);
	});

	it("answers a HEAD as a GET, without the body", async () => {
		const { app } = servingWeb();

		const res = await request(app).head(pluginFilePath(TICK, "web.mjs"));

		expect(res.status).toBe(200);
		expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
	});

	it("answers a file the reader does not give with the app's 404, which no cache keeps for good", async () => {
		const { app } = servingWeb();
		const nothing = await request(app).get("/nothing-here");

		const res = await request(app).get(pluginFilePath(TICK, "server.mjs"));

		expect(res.status).toBe(404);
		expect(res.body).toEqual(nothing.body);
		expect(res.headers["cache-control"] ?? "").not.toContain("immutable");
	});

	it("asks the reader nothing for a path not of the shape the contract gives", async () => {
		const { app, files } = servingWeb();
		const folder = pluginFilePath(TICK, "web.mjs").slice(0, -"web.mjs".length);

		for (const path of [
			`${folder}web.mjs/`,
			`${folder}web.mjs/x`,
			`${folder}./web.mjs`,
			`${folder}%2E%2Fweb.mjs`,
			`${folder}web%2Emjs`,
			`${folder}web.mjs%2F`,
			`${folder}..%2Fserver.mjs`,
			`${folder}%`,
			`${folder}`,
			`${PLUGIN_FILES_PATH}/${TICK.id}/${TICK.version}/web.mjs`,
			`${PLUGIN_FILES_PATH.toUpperCase()}/${TICK.id}/2.0.0%2Bbuild.5/${TICK.hash}/web.mjs`,
			`${PLUGIN_FILES_PATH}/${TICK.id}/2.0.0+build.5/${TICK.hash}/web.mjs`,
			`${PLUGIN_FILES_PATH}//${TICK.id}/2.0.0%2Bbuild.5/${TICK.hash}/web.mjs`,
			`${PLUGIN_FILES_PATH}x/${TICK.id}/2.0.0%2Bbuild.5/${TICK.hash}/web.mjs`,
			PLUGIN_FILES_PATH,
			`${PLUGIN_FILES_PATH}/`,
		]) {
			expect((await request(app).get(path)).status, path).toBe(404);
		}
		expect(files.file.mock.calls).toEqual([]);
	});

	it("serves nothing to another method", async () => {
		const { app, files } = servingWeb();

		for (const method of ["post", "put", "patch", "delete"] as const) {
			expect((await request(app)[method](pluginFilePath(TICK, "web.mjs")).send({})).status, method).toBe(404);
		}
		expect(files.file).not.toHaveBeenCalled();
	});

	it("answers 503, not cached for good, when the files cannot be read", async () => {
		const { app } = appServing(async () => {
			throw new DependencyUnavailableError("postgres", new Error("down"));
		});

		const res = await request(app).get(pluginFilePath(TICK, "web.mjs"));

		expect(res.status).toBe(503);
		expect(res.headers["cache-control"] ?? "").not.toContain("immutable");
	});
});
