import { describe, expect, test } from "vitest";
import { sessionPath, sessionPresenterPath, sessionReviewPath } from "../../../src/router/sessionPaths";

describe("sessionPath", () => {
	test("is the session page's route, with the id encoded", () => {
		expect(sessionPath("5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35")).toBe("/sessions/5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35");
		expect(sessionPath("a/b")).toBe("/sessions/a%2Fb");
	});
});

describe("sessionReviewPath", () => {
	test("is the session path's review page, with the id encoded", () => {
		expect(sessionReviewPath("5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35")).toBe("/sessions/5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35/review");
		expect(sessionReviewPath("a/b")).toBe("/sessions/a%2Fb/review");
	});
});

describe("sessionPresenterPath", () => {
	test("is the session path's presenter view, with the id encoded (F19)", () => {
		expect(sessionPresenterPath("5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35")).toBe("/sessions/5d9c1b2e-7a3f-4e61-9b0c-2f4a6d8e1c35/present");
		expect(sessionPresenterPath("a/b")).toBe("/sessions/a%2Fb/present");
	});
});
