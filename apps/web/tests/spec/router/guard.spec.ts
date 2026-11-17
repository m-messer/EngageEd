import { beforeEach, describe, expect, test, vi } from "vitest";
import { httpError, instructor, networkError } from "../../utils";

type Mocked = ReturnType<typeof vi.fn>;

// A fresh router and auth store for every test, so the "load /me once" cache
// and the current route start clean. axios is re-imported after the reset so
// the test drives the same mock instance the fresh modules use.
async function freshApp() {
	vi.resetModules();
	const axios = (await import("axios")).default as unknown as {
		get: Mocked
		post: Mocked
		interceptors: { response: { use: Mocked } }
	};
	const router = (await import("../../../src/router")).default;
	const store = await import("../../../src/stores/auth");
	return { axios, router, store };
}

describe("auth guard", () => {
	let app: Awaited<ReturnType<typeof freshApp>>;

	beforeEach(async () => {
		app = await freshApp();
	});

	test("redirects a signed-out visitor from /EducatorHome to / carrying returnTo", async () => {
		app.axios.get.mockRejectedValueOnce(httpError(401, { error: "You are not signed in." }, "/api/auth/me"));

		await app.router.push("/EducatorHome");

		expect(app.router.currentRoute.value.path).toBe("/");
		expect(app.router.currentRoute.value.query.returnTo).toBe("/EducatorHome");
		expect(app.axios.get).toHaveBeenCalledTimes(1);
		expect(app.axios.get).toHaveBeenCalledWith("/api/auth/me", expect.anything());
	});

	test("returnTo carries the full attempted path, query and hash included", async () => {
		app.axios.get.mockRejectedValueOnce(httpError(401, { error: "You are not signed in." }, "/api/auth/me"));

		await app.router.push("/EducatorHome?tab=sessions#recent");

		expect(app.router.currentRoute.value.path).toBe("/");
		expect(app.router.currentRoute.value.query.returnTo).toBe("/EducatorHome?tab=sessions#recent");
	});

	test("lets a signed-in instructor through and calls /me only once", async () => {
		app.axios.get.mockResolvedValue({ status: 200, data: { user: instructor } });

		await app.router.push("/EducatorHome");
		expect(app.router.currentRoute.value.path).toBe("/EducatorHome");

		// Leave and come back (e.g. clicking around): no second /me.
		await app.router.push("/");
		await app.router.push("/EducatorHome");

		expect(app.router.currentRoute.value.path).toBe("/EducatorHome");
		expect(app.axios.get).toHaveBeenCalledTimes(1);
		expect(app.store.useAuth().user.value).toEqual(instructor);
	});

	test("sends a signed-in instructor who opens / on to /EducatorHome", async () => {
		app.axios.get.mockResolvedValueOnce({ status: 200, data: { user: instructor } });

		await app.router.push("/");

		expect(app.router.currentRoute.value.path).toBe("/EducatorHome");
	});

	test("sends a signed-in instructor who opens the sign-in page with a returnTo on to that page", async () => {
		app.axios.get.mockResolvedValueOnce({ status: 200, data: { user: instructor } });

		await app.router.push({ path: "/", query: { returnTo: "/EducatorHome?tab=sessions" } });

		expect(app.router.currentRoute.value.fullPath).toBe("/EducatorHome?tab=sessions");
	});

	test("ignores an off-site returnTo for a signed-in instructor", async () => {
		app.axios.get.mockResolvedValueOnce({ status: 200, data: { user: instructor } });

		await app.router.push({ path: "/", query: { returnTo: "//evil.example/EducatorHome" } });

		expect(app.router.currentRoute.value.fullPath).toBe("/EducatorHome");
	});

	test("leaves a signed-out visitor on /", async () => {
		app.axios.get.mockRejectedValueOnce(httpError(401, { error: "You are not signed in." }, "/api/auth/me"));

		await app.router.push("/");

		expect(app.router.currentRoute.value.fullPath).toBe("/");
		expect(app.store.useAuth().loadError.value).toBeNull();
	});

	test("does not call /me for a page without auth meta", async () => {
		app.router.addRoute({ path: "/join/:code", component: { template: "<div />" } });

		await app.router.push("/join/ABC123");

		expect(app.router.currentRoute.value.path).toBe("/join/ABC123");
		expect(app.axios.get).not.toHaveBeenCalled();
	});

	test("an unreachable API sends the visitor to / with a message, and a later navigation retries", async () => {
		app.axios.get.mockRejectedValueOnce(networkError("/api/auth/me"));

		await app.router.push("/EducatorHome");

		expect(app.router.currentRoute.value.path).toBe("/");
		expect(app.router.currentRoute.value.query.returnTo).toBe("/EducatorHome");
		expect(app.store.useAuth().loadError.value).toBe("Cannot connect to server, please try again later.");
		expect(app.store.useAuth().loaded.value).toBe(false);
		// The redirect to the sign-in page does not ask /me a second time.
		expect(app.axios.get).toHaveBeenCalledTimes(1);

		app.axios.get.mockResolvedValueOnce({ status: 200, data: { user: instructor } });
		await app.router.push("/EducatorHome");

		expect(app.router.currentRoute.value.path).toBe("/EducatorHome");
		expect(app.axios.get).toHaveBeenCalledTimes(2);
		expect(app.store.useAuth().loadError.value).toBeNull();
	});

	test("a 503 from /me shows the server's message rather than signing out", async () => {
		app.axios.get.mockRejectedValueOnce(httpError(503, { error: "The service is temporarily unavailable." }, "/api/auth/me"));

		await app.router.push("/EducatorHome");

		expect(app.router.currentRoute.value.path).toBe("/");
		expect(app.store.useAuth().loadError.value).toBe("The service is temporarily unavailable.");
		expect(app.store.useAuth().loaded.value).toBe(false);
	});
});

describe("session ending mid-use", () => {
	test("a 401 from another API call clears the user and returns to / with a notice", async () => {
		const app = await freshApp();
		app.axios.get.mockResolvedValueOnce({ status: 200, data: { user: instructor } });
		await app.router.push("/EducatorHome");

		const onRejected = app.axios.interceptors.response.use.mock.calls[0][1] as (error: unknown) => Promise<unknown>;
		await expect(onRejected(httpError(401, { error: "You are not signed in." }, "/api/collections"))).rejects.toBeTruthy();
		await vi.waitFor(() => expect(app.router.currentRoute.value.path).toBe("/"));

		expect(app.router.currentRoute.value.query.returnTo).toBe("/EducatorHome");
		expect(app.store.useAuth().user.value).toBeNull();
		expect(app.store.useAuth().notice.value).toBe("Your session has ended. Please sign in again.");
		expect(app.axios.get).toHaveBeenCalledTimes(1);
	});

	test("a 401 while already signed out does nothing", async () => {
		const app = await freshApp();
		app.axios.get.mockRejectedValueOnce(httpError(401, { error: "You are not signed in." }, "/api/auth/me"));
		await app.router.push("/");
		const replace = vi.spyOn(app.router, "replace");

		const onRejected = app.axios.interceptors.response.use.mock.calls[0][1] as (error: unknown) => Promise<unknown>;
		await expect(onRejected(httpError(401, { error: "x" }, "/api/collections"))).rejects.toBeTruthy();

		expect(replace).not.toHaveBeenCalled();
		expect(app.store.useAuth().notice.value).toBeNull();
	});
});
