import request from "supertest";
import { describe, expect, it } from "vitest";
import { INSTALLED_PLUGINS_HEADER } from "@engageed/shared";
import { createTestApp } from "../support/auth";

// F15, slice host-modules (ADR-016): every API response tells the browser
// which installed plugins it was answered with, so a page that holds another
// digest reads the list again before it uses the response.

const HEADER = INSTALLED_PLUGINS_HEADER.toLowerCase();

describe(`the ${INSTALLED_PLUGINS_HEADER} header`, () => {
	it("is on every /api response, the guard's 401 and the 415 included", async () => {
		const { app } = createTestApp({ installedPlugins: { digest: () => "digest-1", files: { file: async () => undefined } } });

		const responses = [
			await request(app).get("/api/auth/me"),
			await request(app).get("/api/nothing"),
			await request(app).post("/api/auth/logout").type("form").send({ any: "thing" }),
			await request(app).post("/api/auth/logout").set("Content-Type", "application/json").send("{"),
		];

		expect(responses.map(({ status }) => status)).toEqual([401, 401, 415, 400]);
		for (const res of responses) {
			expect(res.headers[HEADER], String(res.status)).toBe("digest-1");
		}
	});

	it("is read afresh for each request", async () => {
		let digest = "before";
		const { app } = createTestApp({ installedPlugins: { digest: () => digest, files: { file: async () => undefined } } });
		expect((await request(app).get("/api/auth/me")).headers[HEADER]).toBe("before");

		digest = "after";

		expect((await request(app).get("/api/auth/me")).headers[HEADER]).toBe("after");
	});

	it("is not on responses outside /api", async () => {
		const { app } = createTestApp({ installedPlugins: { digest: () => "digest-1", files: { file: async () => undefined } } });

		for (const path of ["/health", "/nothing", "/apix"]) {
			expect((await request(app).get(path)).headers[HEADER], path).toBeUndefined();
		}
	});

	it("is left out when the app is not told of installed plugins", async () => {
		const { app } = createTestApp();

		expect((await request(app).get("/api/auth/me")).headers[HEADER]).toBeUndefined();
	});
});
