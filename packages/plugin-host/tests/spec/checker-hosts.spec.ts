import { describe, expect, it } from "vitest";
import { disallowedCheckerSetting, parseCheckerHosts } from "../../src/index.js";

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

describe("disallowedCheckerSetting", () => {
	const hosts = ["checker.example.org", "[::1]"];

	it("finds nothing in values that are not URLs, even with a colon", () => {
		expect(
			disallowedCheckerSetting({ TOKEN: "user:secret", MODE: "strict", NAME: "urn:example:grader", PASS: "s3cret==", EMPTY: "" }, []),
		).toBeUndefined();
	});

	it("allows an http or https URL whose host is listed, whatever its case or port", () => {
		expect(disallowedCheckerSetting({ URL: "https://CHECKER.example.org:8443/x", OTHER: "http://[::1]:9000/" }, hosts)).toBeUndefined();
	});

	it("gives the key of a URL whose host is not listed", () => {
		expect(disallowedCheckerSetting({ MODE: "strict", URL: "foo://Elsewhere.example/x" }, hosts)).toEqual({ key: "URL", reason: "host" });
	});

	it("does not take user information for the host", () => {
		expect(disallowedCheckerSetting({ URL: "http://checker.example.org@elsewhere.example/" }, hosts)).toEqual({ key: "URL", reason: "host" });
	});

	// Review finding 4: a URL of another scheme, or a host and port without a scheme, escaped the check.
	it.each([
		["a file URL", "file:///etc/passwd"],
		["a file URL without slashes for a host", "file:/etc/passwd"],
		["an ftp URL of a listed host", "ftp://checker.example.org/"],
		["a WebSocket URL of a listed host", "wss://checker.example.org/socket"],
		["a Redis URL of a listed host", "redis://checker.example.org:6379"],
		["a URL of a scheme of its own with a path", "custom:/var/run/checker.sock"],
		["a URL with spaces before it and a tab in its scheme, which the parser drops", "  cus\ttom:/var/run/checker.sock"],
	])("refuses %s for its scheme", (_what, value) => {
		expect(disallowedCheckerSetting({ MODE: "strict", URL: value }, hosts)).toEqual({ key: "URL", reason: "scheme" });
	});

	it.each([
		["a name and port", "checker.internal:8080"],
		["localhost and a port", "localhost:8080"],
		["a name, a port and a path", "localhost:8080/check"],
		["an address and port", "127.0.0.1:9000"],
		["an IPv6 address and port", "[::2]:9000"],
	])("checks the host of %s written without a scheme", (_what, value) => {
		expect(disallowedCheckerSetting({ URL: value }, hosts)).toEqual({ key: "URL", reason: "host" });
	});

	it("allows a listed host and port written without a scheme", () => {
		expect(disallowedCheckerSetting({ URL: "Checker.example.org:9000/check", OTHER: "[::1]:9000" }, hosts)).toBeUndefined();
	});

	it("counts a word and digits after one colon as a host and port", () => {
		expect(disallowedCheckerSetting({ TOKEN: "grader:1234" }, hosts)).toEqual({ key: "TOKEN", reason: "host" });
	});
});
