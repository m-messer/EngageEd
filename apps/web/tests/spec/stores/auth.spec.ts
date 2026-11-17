import axios from "axios";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
	clearUser,
	loadCurrentUser,
	resetAuth,
	setUser,
	signOut,
	useAuth,
} from "../../../src/stores/auth";
import { deferred, httpError, instructor, networkError } from "../../utils";

const mockedAxios = axios as unknown as {
	get: ReturnType<typeof vi.fn>
	post: ReturnType<typeof vi.fn>
};

describe("auth store", () => {
	beforeEach(() => {
		resetAuth();
	});

	test("loads the current user once and caches it", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { user: instructor } });

		await expect(loadCurrentUser()).resolves.toEqual(instructor);
		await expect(loadCurrentUser()).resolves.toEqual(instructor);

		const { user, loaded, isSignedIn } = useAuth();
		expect(user.value).toEqual(instructor);
		expect(loaded.value).toBe(true);
		expect(isSignedIn.value).toBe(true);
		expect(mockedAxios.get).toHaveBeenCalledTimes(1);
	});

	test("concurrent loads share one request", async () => {
		const pending = deferred();
		mockedAxios.get.mockReturnValueOnce(pending.promise);

		const first = loadCurrentUser();
		const second = loadCurrentUser();
		pending.resolve({ status: 200, data: { user: instructor } });

		await expect(Promise.all([first, second])).resolves.toEqual([instructor, instructor]);
		expect(mockedAxios.get).toHaveBeenCalledTimes(1);
	});

	test("a 401 means signed out, and is cached", async () => {
		mockedAxios.get.mockRejectedValueOnce(httpError(401, { error: "You are not signed in." }, "/api/auth/me"));

		await expect(loadCurrentUser()).resolves.toBeNull();
		await expect(loadCurrentUser()).resolves.toBeNull();

		const { loaded, isSignedIn, loadError } = useAuth();
		expect(loaded.value).toBe(true);
		expect(isSignedIn.value).toBe(false);
		expect(loadError.value).toBeNull();
		expect(mockedAxios.get).toHaveBeenCalledTimes(1);
	});

	test("a network error or 503 is not cached as signed out", async () => {
		mockedAxios.get.mockRejectedValueOnce(networkError("/api/auth/me"));
		await expect(loadCurrentUser()).rejects.toBeTruthy();

		const { loaded, loadError } = useAuth();
		expect(loaded.value).toBe(false);
		expect(loadError.value).toBe("Cannot connect to server, please try again later.");

		mockedAxios.get.mockRejectedValueOnce(httpError(503, { error: "The service is temporarily unavailable." }, "/api/auth/me"));
		await expect(loadCurrentUser()).rejects.toBeTruthy();
		expect(loadError.value).toBe("The service is temporarily unavailable.");

		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { user: instructor } });
		await expect(loadCurrentUser()).resolves.toEqual(instructor);
		expect(loadError.value).toBeNull();
		expect(mockedAxios.get).toHaveBeenCalledTimes(3);
	});

	test("setUser marks the state loaded, so no /me call follows", async () => {
		setUser(instructor);

		await expect(loadCurrentUser()).resolves.toEqual(instructor);
		expect(mockedAxios.get).not.toHaveBeenCalled();
	});

	test("signOut calls logout and clears the user", async () => {
		setUser(instructor);
		mockedAxios.post.mockResolvedValueOnce({ status: 204, data: "" });

		await signOut();

		expect(mockedAxios.post).toHaveBeenCalledWith("/api/auth/logout", {}, expect.anything());
		expect(useAuth().user.value).toBeNull();
		expect(useAuth().loaded.value).toBe(true);
	});

	test("signOut treats a 401 as already signed out", async () => {
		setUser(instructor);
		mockedAxios.post.mockRejectedValueOnce(httpError(401, { error: "You are not signed in." }, "/api/auth/logout"));

		await signOut();

		expect(useAuth().user.value).toBeNull();
	});

	test("signOut keeps the user when the API cannot be reached", async () => {
		setUser(instructor);
		mockedAxios.post.mockRejectedValueOnce(networkError("/api/auth/logout"));

		await expect(signOut()).rejects.toBeTruthy();
		expect(useAuth().user.value).toEqual(instructor);
	});

	test("clearUser can leave a notice", () => {
		setUser(instructor);
		clearUser("Your session has ended. Please sign in again.");

		expect(useAuth().user.value).toBeNull();
		expect(useAuth().notice.value).toBe("Your session has ended. Please sign in again.");
	});
});
