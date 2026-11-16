import { describe, expect, it } from "vitest";
import request from "supertest";
import app from "../../src/app";

describe("app", () => {
	it("responds on the root route", async () => {
		const res = await request(app).get("/");

		expect(res.status).toBe(200);
		expect(res.text).toBe("Hello, TypeScript Express!");
	});

	it("reports healthy on /health", async () => {
		const res = await request(app).get("/health");

		expect(res.status).toBe(200);
		expect(res.body).toEqual({ status: "ok" });
	});
});
