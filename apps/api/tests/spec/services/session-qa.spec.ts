import { describe, expect, it } from "vitest";
import { toSessionQaSettings, toSessionQaState } from "../../../src/services/session-qa";

describe("toSessionQaSettings", () => {
	it("gives the instructor the stored switch and limit", () => {
		expect(toSessionQaSettings({ qaEnabled: true, qaPerMinute: 12 })).toEqual({ enabled: true, perMinute: 12 });
		expect(toSessionQaSettings({ qaEnabled: false, qaPerMinute: 5 })).toEqual({ enabled: false, perMinute: 5 });
	});
});

describe("toSessionQaState", () => {
	it("is open while Q&A is switched on and the session is live", () => {
		expect(toSessionQaState({ status: "live", qa: { enabled: true, perMinute: 7 } })).toEqual({ open: true, slot: false, perMinute: 7 });
	});

	it("is closed while Q&A is switched off", () => {
		expect(toSessionQaState({ status: "live", qa: { enabled: false, perMinute: 7 } })).toEqual({ open: false, slot: false, perMinute: 7 });
	});

	it("is closed once the session has ended, keeping the limit", () => {
		expect(toSessionQaState({ status: "ended", qa: { enabled: true, perMinute: 30 } })).toEqual({ open: false, slot: false, perMinute: 30 });
	});
});
