import { describe, expect, it } from "vitest";
import { describeInstall, failureLine } from "../../src/plugin-command";
import { DependencyUnavailableError } from "../../src/services/errors";
import { PluginInstallError } from "../../src/services/installed-plugins";

// F15, slice store: the sentences the plugins command prints (ADR-016). The
// command itself is run in plugins.command.spec.ts.

const installed = { id: "org.example.tick", version: "1.1.0", outcome: "installed", announcement: "sent" } as const;

describe("what install prints", () => {
	it("says the version is active, that it is enabled, and that nothing needs restarting", () => {
		const text = describeInstall(installed, true);

		expect(text).toContain("org.example.tick 1.1.0");
		expect(text).toContain("active");
		expect(text).toContain("enabled");
		expect(text).toContain("processes");
		expect(text).toContain("open pages");
		expect(text).toContain("without a restart");
	});

	it("says how to enable a plugin that an upgrade left disabled", () => {
		const text = describeInstall({ ...installed, outcome: "replaced" }, false);

		expect(text).toContain("disabled");
		expect(text).toContain("enable org.example.tick");
	});

	it("says when running processes find a change Valkey could not announce", () => {
		expect(describeInstall({ ...installed, announcement: "failed" }, true)).toContain("30 seconds");
	});

	it("says that the same files changed nothing", () => {
		const text = describeInstall({ ...installed, outcome: "unchanged", announcement: "not_needed" }, false);

		expect(text).toContain("already installed");
		expect(text).toContain("disabled");
		expect(text).not.toContain("30 seconds");
	});
});

describe("what a failure prints", () => {
	it("gives a refusal's own sentence on one line, with nothing a terminal would act on", () => {
		const line = failureLine(new PluginInstallError("unsupported_contract", "It needs \u001b[2J^2.0.0\nand‮ more."));

		expect(line).toBe("It needs ?[2J^2.0.0?and? more.");
	});

	it("names the service that does not answer, and not why", () => {
		const line = failureLine(new DependencyUnavailableError("postgres", new Error("postgres://engageed:a-password@db/engageed")));

		expect(line).toContain("Postgres");
		expect(line).not.toContain("a-password");
	});

	it("withholds a failed query, and any stack", () => {
		const query = Object.assign(new Error("Failed query: insert\nparams: the-archive"), { query: "insert", params: ["the-archive"] });

		const line = failureLine(query);

		expect(line).not.toContain("the-archive");
		expect(line).not.toContain(" at ");
		expect(line.endsWith(".")).toBe(true);
	});
});
