import axios from "axios";
import { describe, expect, test } from "vitest";
import { countPresenters, createPresenterCode, disconnectPresenters, fetchPresenterScreen, pairPresenter } from "../../../src/api/presenters";
import { presenterScreen } from "../../presenterFixtures";
import type { MockedAxios } from "../../questionFixtures";
import { httpError } from "../../utils";

const mockedAxios = axios as unknown as MockedAxios;

const SESSION_ID = "5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35";
const json = expect.objectContaining({ headers: expect.objectContaining({ "Content-Type": "application/json" }) });

describe("presenters API client (F19)", () => {
	test("pairPresenter posts the code as JSON", async () => {
		mockedAxios.post.mockResolvedValueOnce({ status: 204, data: "" });

		await expect(pairPresenter("K7P4QXM2")).resolves.toBeUndefined();
		expect(mockedAxios.post).toHaveBeenCalledWith("/api/presenters", { code: "K7P4QXM2" }, json);
	});

	test("fetchPresenterScreen reads the paired projector's screen, or null when it is not paired", async () => {
		const screen = presenterScreen();
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { screen } });
		await expect(fetchPresenterScreen()).resolves.toEqual(screen);
		expect(mockedAxios.get).toHaveBeenLastCalledWith("/api/presenters/me/screen", expect.objectContaining({ headers: { Accept: "application/json" } }));

		mockedAxios.get.mockRejectedValueOnce(httpError(401, { error: "This projector is not paired with a session." }));
		await expect(fetchPresenterScreen()).resolves.toBeNull();

		mockedAxios.get.mockRejectedValueOnce(httpError(503, { error: "Down." }));
		await expect(fetchPresenterScreen()).rejects.toMatchObject({ response: { status: 503 } });
	});

	test("createPresenterCode posts {} to the session's presenter codes and returns the parsed code", async () => {
		const reply = { code: "K7P4QXM2", expiresAt: "2026-11-17T10:05:00.000Z" };
		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: reply });

		await expect(createPresenterCode(SESSION_ID)).resolves.toEqual(reply);
		expect(mockedAxios.post).toHaveBeenCalledWith(`/api/sessions/${SESSION_ID}/presenter-codes`, {}, json);

		mockedAxios.post.mockResolvedValueOnce({ status: 201, data: { code: "short", expiresAt: reply.expiresAt } });
		await expect(createPresenterCode(SESSION_ID)).rejects.toThrow();
	});

	test("countPresenters reads how many projectors are paired", async () => {
		mockedAxios.get.mockResolvedValueOnce({ status: 200, data: { count: 2 } });

		await expect(countPresenters(SESSION_ID)).resolves.toBe(2);
		expect(mockedAxios.get).toHaveBeenLastCalledWith(`/api/sessions/${SESSION_ID}/presenters`, expect.anything());
	});

	test("disconnectPresenters deletes the session's projectors with an empty JSON body", async () => {
		mockedAxios.delete.mockResolvedValueOnce({ status: 204, data: "" });

		await expect(disconnectPresenters(SESSION_ID)).resolves.toBeUndefined();
		expect(mockedAxios.delete).toHaveBeenCalledWith(`/api/sessions/${SESSION_ID}/presenters`, expect.objectContaining({ data: {}, headers: expect.objectContaining({ "Content-Type": "application/json" }) }));
	});
});
