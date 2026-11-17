import { describe, expect, it } from "vitest";
import { isSameOrigin } from "../../src/realtime";

// Unit tests of the Origin check behind rule 18; the handshake itself is
// tested in realtime.spec.ts.
describe("isSameOrigin", () => {
	it("allows a request without an Origin header (same-origin long-polling GETs send none)", () => {
		expect(isSameOrigin(undefined, "localhost:8080", false)).toBe(true);
	});

	it("allows the request's own host, over http, or https when cookies are Secure", () => {
		expect(isSameOrigin("http://localhost:8080", "localhost:8080", false)).toBe(true);
		expect(isSameOrigin("https://engageed.example.ac.uk", "engageed.example.ac.uk", true)).toBe(true);
		expect(isSameOrigin("HTTPS://EngageEd.Example.ac.uk", "engageed.example.ac.uk", true)).toBe(true);
	});

	it("refuses another host, port or scheme, the opaque origin and anything that is not an origin", () => {
		for (const origin of [
			"https://evil.example",
			"http://localhost:8081",
			"https://localhost:8080",
			"null",
			"",
			"localhost:8080",
			"http://localhost:8080/path",
			"http://user@localhost:8080",
		]) {
			expect(isSameOrigin(origin, "localhost:8080", false), origin).toBe(false);
		}
		expect(isSameOrigin("http://engageed.example.ac.uk", "engageed.example.ac.uk", true)).toBe(false);
	});

	it("refuses an Origin when the request names no host", () => {
		expect(isSameOrigin("http://localhost:8080", undefined, false)).toBe(false);
		expect(isSameOrigin("http://localhost:8080", "", false)).toBe(false);
	});
});
