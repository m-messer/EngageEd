import axios from "axios";
import { describe, expect, test, vi } from "vitest";
import {
	CONNECTION_ERROR_MESSAGE,
	createUnauthorizedHandler,
	errorMessage,
	errorStatus,
	fetchCurrentUser,
	logout,
	signInUrl,
} from "../../../src/api/auth";
import { httpError, instructor, networkError } from "../../utils";

const mockedAxios = axios as unknown as {
	get: ReturnType<typeof vi.fn>
	post: ReturnType<typeof vi.fn>
};

describe("errorMessage", () => {
	test("uses the server's error string", () => {
		expect(errorMessage(httpError(401, { error: "You are not signed in." }))).toBe("You are not signed in.");
		expect(errorMessage(httpError(429, { error: "Too many attempts." }))).toBe("Too many attempts.");
		expect(errorMessage(httpError(503, { error: "The service is temporarily unavailable." }))).toBe(
			"The service is temporarily unavailable.",
		);
	});

	test("falls back to the connection message when no response arrived", () => {
		expect(errorMessage(networkError())).toBe(CONNECTION_ERROR_MESSAGE);
		expect(CONNECTION_ERROR_MESSAGE).toBe("Cannot connect to server, please try again later.");
	});

	test("falls back to the connection message when the body is not the API's error shape", () => {
		expect(errorMessage(httpError(502, "<html>Bad Gateway</html>"))).toBe(CONNECTION_ERROR_MESSAGE);
		expect(errorMessage(httpError(500, { message: "nope" }))).toBe(CONNECTION_ERROR_MESSAGE);
		expect(errorMessage(httpError(500, { error: "" }))).toBe(CONNECTION_ERROR_MESSAGE);
		expect(errorMessage(new Error("boom"))).toBe(CONNECTION_ERROR_MESSAGE);
		expect(errorMessage(undefined)).toBe(CONNECTION_ERROR_MESSAGE);
	});
});

describe("errorStatus", () => {
	test("reads the status, or undefined without a response", () => {
		expect(errorStatus(httpError(409, { error: "x" }))).toBe(409);
		expect(errorStatus(networkError())).toBeUndefined();
		expect(errorStatus(null)).toBeUndefined();
	});
});

describe("auth calls", () => {
	const jsonHeaders = expect.objectContaining({
		headers: expect.objectContaining({ "Content-Type": "application/json" }),
	});

	test("logout posts an empty JSON object", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 204, data: "" });

		await logout();
		expect(mockedAxios.post).toHaveBeenCalledWith("/api/auth/logout", {}, jsonHeaders);
	});

	test("fetchCurrentUser returns the user on 200", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { user: instructor } });

		await expect(fetchCurrentUser()).resolves.toEqual(instructor);
		expect(mockedAxios.get).toHaveBeenCalledWith("/api/auth/me", expect.anything());
	});

	test("fetchCurrentUser returns null on 401", async () => {
		mockedAxios.get.mockRejectedValueOnce(httpError(401, { error: "You are not signed in." }, "/api/auth/me"));

		await expect(fetchCurrentUser()).resolves.toBeNull();
	});

	test("fetchCurrentUser rejects on network errors and 503", async () => {
		mockedAxios.get.mockRejectedValueOnce(networkError("/api/auth/me"));
		await expect(fetchCurrentUser()).rejects.toBeTruthy();

		mockedAxios.get.mockRejectedValueOnce(httpError(503, { error: "Down." }, "/api/auth/me"));
		await expect(fetchCurrentUser()).rejects.toBeTruthy();
	});
});

describe("signInUrl", () => {
	test("starts single sign-on and returns to the given path", () => {
		expect(signInUrl("/EducatorHome")).toBe("/api/auth/login?returnTo=%2FEducatorHome");
	});

	test("encodes a path with its own query and hash", () => {
		const url = signInUrl("/collections/7?tab=questions&x=a b#top");
		expect(url).toBe("/api/auth/login?returnTo=%2Fcollections%2F7%3Ftab%3Dquestions%26x%3Da%20b%23top");
		expect(new URL(url, "https://engageed.example").searchParams.get("returnTo")).toBe("/collections/7?tab=questions&x=a b#top");
	});

	test.each([
		["nothing", undefined],
		["an empty string", ""],
		["another site", "https://evil.example/"],
		["a protocol-relative URL", "//evil.example"],
		["a backslash trick", "/\\evil.example"],
		["a relative path", "EducatorHome"],
		["a repeated query value", ["/a", "/b"]],
	])("falls back to the instructor home for %s", (_label, value) => {
		expect(signInUrl(value)).toBe("/api/auth/login?returnTo=%2FEducatorHome");
	});
});

describe("createUnauthorizedHandler", () => {
	test("reports a 401 from any other API call and still rejects", async () => {
		const onUnauthorized = vi.fn();
		const handler = createUnauthorizedHandler(onUnauthorized);
		const error = httpError(401, { error: "You are not signed in." }, "/api/collections");

		await expect(handler(error)).rejects.toBe(error);
		expect(onUnauthorized).toHaveBeenCalledTimes(1);
	});

	test("ignores 401s from the auth endpoints themselves", async () => {
		const onUnauthorized = vi.fn();
		const handler = createUnauthorizedHandler(onUnauthorized);

		for (const url of ["/api/auth/me", "/api/auth/logout"]) {
			await expect(handler(httpError(401, { error: "x" }, url))).rejects.toBeTruthy();
		}
		expect(onUnauthorized).not.toHaveBeenCalled();
	});

	test("ignores 401s from the participant endpoints: a student is not signed in, and an instructor stays signed in", async () => {
		const onUnauthorized = vi.fn();
		const handler = createUnauthorizedHandler(onUnauthorized);

		for (const url of ["/api/participants", "/api/participants/me"]) {
			await expect(handler(httpError(401, { error: "x" }, url))).rejects.toBeTruthy();
		}
		expect(onUnauthorized).not.toHaveBeenCalled();
	});

	// F19 (ADR-017): a projector is not signed in, and an instructor who opens /present in their own browser stays signed in.
	test("ignores 401s from the presenter endpoints: an unpaired projector says nothing about an instructor's sign-in", async () => {
		const onUnauthorized = vi.fn();
		const handler = createUnauthorizedHandler(onUnauthorized);

		for (const url of ["/api/presenters", "/api/presenters/me/screen"]) {
			await expect(handler(httpError(401, { error: "x" }, url))).rejects.toBeTruthy();
		}
		expect(onUnauthorized).not.toHaveBeenCalled();
	});

	test("still reports a 401 from an instructor's presenter routes under a session", async () => {
		const onUnauthorized = vi.fn();
		const handler = createUnauthorizedHandler(onUnauthorized);

		await expect(handler(httpError(401, { error: "x" }, "/api/sessions/5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35/presenters"))).rejects.toBeTruthy();
		expect(onUnauthorized).toHaveBeenCalledTimes(1);
	});

	test("ignores other statuses and network errors", async () => {
		const onUnauthorized = vi.fn();
		const handler = createUnauthorizedHandler(onUnauthorized);

		await expect(handler(httpError(403, { error: "x" }, "/api/collections"))).rejects.toBeTruthy();
		await expect(handler(networkError("/api/collections"))).rejects.toBeTruthy();
		expect(onUnauthorized).not.toHaveBeenCalled();
	});
});
