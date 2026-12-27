import { describe, expect, it } from "vitest";
import { keyNamingDisallowedHost, parseCheckerHosts } from "../../src/index.js";

// F15, slice checker-settings (ADR-016): PLUGIN_CHECKER_HOSTS lists the hosts
// an installed plugin's checker settings may name in a URL. The API and the
// worker read it with one parser, and check settings with one rule.

describe("parseCheckerHosts", () => {
	it("allows no host for empty text", () => {
		expect(parseCheckerHosts("")).toEqual([]);
	});

	it("lists host names and addresses, trimmed and in lower case", () => {
		expect(parseCheckerHosts(" Checker.Example.Org ,10.0.0.5")).toEqual(["checker.example.org", "10.0.0.5"]);
	});

	it("takes an IPv6 address in brackets, as a URL writes it", () => {
		expect(parseCheckerHosts("[::1]")).toEqual(["[::1]"]);
	});

	it.each([
		["an IPv6 address without brackets", "::1"],
		["an address written another way", "0x7f.1"],
		["a trailing dot only", "."],
		["a backslash", "checker.example.org\\x"],
	])("refuses %s, by its place in the list", (_what, entry) => {
		expect(() => parseCheckerHosts(`checker.example.org,${entry}`)).toThrow("Invalid environment variables: PLUGIN_CHECKER_HOSTS (entry 2");
	});
});

describe("keyNamingDisallowedHost", () => {
	const hosts = ["checker.example.org", "[::1]"];

	it("finds nothing in values that are not URLs", () => {
		expect(keyNamingDisallowedHost({ TOKEN: "user:secret", MODE: "strict", FILE: "file:///etc/passwd" }, [])).toBeUndefined();
	});

	it("allows a URL whose host is listed, whatever its case, scheme or port", () => {
		expect(keyNamingDisallowedHost({ URL: "https://CHECKER.example.org:8443/x", OTHER: "http://[::1]:9000/" }, hosts)).toBeUndefined();
	});

	it("gives the key of a URL whose host is not listed", () => {
		expect(keyNamingDisallowedHost({ MODE: "strict", URL: "foo://Elsewhere.example/x" }, hosts)).toBe("URL");
	});

	it("does not take user information for the host", () => {
		expect(keyNamingDisallowedHost({ URL: "http://checker.example.org@elsewhere.example/" }, hosts)).toBe("URL");
	});
});
