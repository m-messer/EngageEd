import request from "supertest";
import { describe, expect, it } from "vitest";
import { installedPluginsResponseSchema, type InstalledPluginsResponse } from "@engageed/shared";
import { createPluginsRouter } from "../../../src/routes/plugins";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { createTestApp } from "../../support/auth";

// F15, slice host-modules (ADR-016): `GET /api/plugins` lists the enabled
// installed plugins to anyone, as students never sign in.

const LISTED: InstalledPluginsResponse = {
	digest: "digest-1",
	plugins: [{ id: "org.example.tick", version: "1.0.0", stylesheet: true, hash: "0123456789abcdef" }],
};

function appListing(list: () => Promise<InstalledPluginsResponse>) {
	return createTestApp({ routers: [{ path: "/api/plugins", router: createPluginsRouter({ installedPlugins: { list } }) }] }).app;
}

describe("GET /api/plugins", () => {
	it("answers the list without a sign-in, as the contract has it", async () => {
		const res = await request(appListing(async () => LISTED)).get("/api/plugins");

		expect(res.status, res.text).toBe(200);
		expect(installedPluginsResponseSchema.parse(res.body)).toEqual(LISTED);
	});

	it("is never stored by a cache, as it changes with every install", async () => {
		const res = await request(appListing(async () => LISTED)).get("/api/plugins");

		expect(res.headers["cache-control"]).toBe("no-store");
	});

	it("answers 503 when the plugins cannot be read", async () => {
		const res = await request(
			appListing(async () => {
				throw new DependencyUnavailableError("postgres", new Error("down"));
			}),
		).get("/api/plugins");

		expect(res.status).toBe(503);
	});
});
