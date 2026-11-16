import axios from "axios";
import { describe, expect, test, vi } from "vitest";
import {
	CONNECTION_ERROR_MESSAGE,
	createUnauthorizedHandler,
	errorMessage,
	errorStatus,
	fetchCurrentUser,
	login,
	logout,
	register,
} from "../../../src/api/auth";
import { httpError, instructor, networkError } from "../../utils";

const mockedAxios = axios as unknown as {
	get: ReturnType<typeof vi.fn>
	post: ReturnType<typeof vi.fn>
};

describe("errorMessage", () => {
	test("uses the server's error string", () => {
		expect(errorMessage(httpError(401, { error: "Incorrect email or password." }))).toBe("Incorrect email or password.");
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

	test("login posts JSON to a relative URL and returns the parsed user", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 200, data: { user: instructor } });

		const body = { email: instructor.email, password: "pw" };
		await expect(login(body)).resolves.toEqual(instructor);
		expect(mockedAxios.post).toHaveBeenCalledWith("/api/auth/login", body, jsonHeaders);
	});

	test("login rejects a response that is not the contract's shape", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 200, data: "<!doctype html>" });

		await expect(login({ email: instructor.email, password: "pw" })).rejects.toBeTruthy();
	});

	test("register posts JSON and returns the parsed user", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { user: instructor } });

		const body = { email: instructor.email, displayName: instructor.displayName, password: "SomePassword1!" };
		await expect(register(body)).resolves.toEqual(instructor);
		expect(mockedAxios.post).toHaveBeenCalledWith("/api/auth/register", body, jsonHeaders);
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

		for (const url of ["/api/auth/me", "/api/auth/login", "/api/auth/register", "/api/auth/logout"]) {
			await expect(handler(httpError(401, { error: "x" }, url))).rejects.toBeTruthy();
		}
		expect(onUnauthorized).not.toHaveBeenCalled();
	});

	test("ignores other statuses and network errors", async () => {
		const onUnauthorized = vi.fn();
		const handler = createUnauthorizedHandler(onUnauthorized);

		await expect(handler(httpError(403, { error: "x" }, "/api/collections"))).rejects.toBeTruthy();
		await expect(handler(networkError("/api/collections"))).rejects.toBeTruthy();
		expect(onUnauthorized).not.toHaveBeenCalled();
	});
});
