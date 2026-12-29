import { describe, expect, it } from "vitest";
import { type CheckerFacade, CheckerUnavailableError, createCheckerFacade } from "@engageed/checkers";
import { createServerRegistry, type ServerRegistry } from "@engageed/plugin-sdk/server";
import { shortPlugin } from "@engageed/plugin-sdk/testing";
import { buildTestParts, hostOver, InstalledPlugins, pluginArchive, TICK } from "../support/plugins.js";

/*
 * F15, slice registry: the registry and the facades the services keep while
 * the plugins behind them change (ADR-016). Each member of the real ones has
 * a call here whose answer depends on an installed plugin. The types ask for
 * a call for every member, and a test compares them with the members the
 * real ones have, so one added later cannot be forgotten.
 */

const question = { type: TICK, content: {} };

const registryCalls: { [Member in keyof ServerRegistry]: (registry: Pick<ServerRegistry, Member>) => unknown } = {
	plugins: ({ plugins }) => plugins.map(({ type }) => type),
	plugin: ({ plugin }) => plugin(TICK)?.type,
	isChecked: ({ isChecked }) => isChecked(TICK),
	readContent: ({ readContent }) => readContent(TICK, 1, { text: "content" }),
	parseContentInput: ({ parseContentInput }) => parseContentInput(TICK, { text: "input" }),
	parseAnswer: ({ parseAnswer }) => parseAnswer({ type: TICK, text: "answer" }),
	summarise: ({ summarise }) => summarise(question, [{ answer: { type: TICK }, evaluation: null }], []),
	feedbackFor: ({ feedbackFor }) => feedbackFor(question, { type: TICK }, null, []),
};

const facadeCalls: { [Member in keyof CheckerFacade]: (facade: Pick<CheckerFacade, Member>) => unknown } = {
	check: ({ check }) => check(TICK, { references: ["1"], response: "1", settings: {} }),
	equivalent: ({ equivalent }) => equivalent(TICK, "1", "1", {}),
	preview: ({ preview }) => preview(TICK, "1", {}),
	has: ({ has }) => has(TICK),
};

/** What a call gives, or the name of the error it fails with. */
async function outcomeOf(call: () => unknown): Promise<unknown> {
	try {
		return await call();
	} catch (error) {
		return (error as Error).name;
	}
}

const registryMembers = Object.keys(registryCalls) as (keyof ServerRegistry)[];
const facadeMembers = Object.keys(facadeCalls) as (keyof CheckerFacade)[];

/** A host over an installed plugin with a checker that answers everything, not refreshed yet. */
async function hostToRefresh() {
	const createChecker =
		"return { check: async () => ({ correct: true }), equivalent: async () => true, preview: async () => ({ reading: \"one\" }) };";
	const installed = new InstalledPlugins([await pluginArchive(TICK, { envName: "TICK", createChecker })]);
	return hostOver(installed).host;
}

describe("the registry a host gives the services", () => {
	it("has every member of a real one", async () => {
		const real = createServerRegistry([shortPlugin]);
		const { registry } = await hostToRefresh();

		expect(Object.keys(real).sort()).toEqual([...registryMembers].sort());
		expect(Object.keys(real).filter((member) => !(member in registry))).toEqual([]);
	});

	it.each(registryMembers)("asks the newest snapshot for %s", async (member) => {
		const host = await hostToRefresh();
		const { registry } = host;
		const call = (over: ServerRegistry) => registryCalls[member](over as never);
		const before = call(registry);
		expect(before).toEqual(call(createServerRegistry([shortPlugin])));

		await host.refresh();

		expect(call(registry)).not.toEqual(before);
		expect(call(registry)).toEqual(call(host.current().registry));
	});

	it("asks the newest snapshot through a function taken off it earlier too", async () => {
		const host = await hostToRefresh();
		const { plugin, parseAnswer } = host.registry;

		await host.refresh();

		expect(plugin(TICK)?.type).toBe(TICK);
		expect(parseAnswer({ type: TICK })).toMatchObject({ status: "ok" });
	});

	it("keeps to a run's snapshot inside it", async () => {
		const host = await hostToRefresh();
		const { registry } = host;

		await host.run(async () => {
			await host.refresh();
			expect(registry.plugin(TICK)).toBeUndefined();
			await host.catchUp();
			expect(registry.plugin(TICK)?.type).toBe(TICK);
		});
	});
});

describe("a checker facade a host gives the services", () => {
	it("has every member of a real one", async () => {
		const real = createCheckerFacade({ checkers: {}, timeoutMs: 1000 });
		const facade = (await hostToRefresh()).facade(({ checkers }) => checkers);

		expect(Object.keys(real).sort()).toEqual([...facadeMembers].sort());
		expect(Object.keys(real).filter((member) => !(member in facade))).toEqual([]);
	});

	it.each(facadeMembers)("asks the newest snapshot's for %s", async (member) => {
		const host = await hostToRefresh();
		const facade = host.facade(({ checkers }) => checkers);
		const call = (over: CheckerFacade) => outcomeOf(() => facadeCalls[member](over as never));
		const before = await call(facade);
		expect(before).toEqual(member === "has" ? false : new CheckerUnavailableError().name);

		await host.refresh();

		expect(await call(facade)).not.toEqual(before);
		expect(await call(facade)).toEqual(await call(host.current().parts.checkers));
	});

	it("keeps to a run's snapshot inside it", async () => {
		const host = await hostToRefresh();
		const facade = host.facade(({ checkers }) => checkers);

		await host.run(async () => {
			await host.refresh();
			expect(facade.has(TICK)).toBe(false);
			await host.catchUp();
			expect(facade.has(TICK)).toBe(true);
		});
	});

	it("is the one the app selects from its parts", async () => {
		const installed = new InstalledPlugins([await pluginArchive(TICK, { envName: "TICK" })]);
		const none = createCheckerFacade({ checkers: {}, timeoutMs: 1000 });
		const { host } = hostOver(installed, { buildParts: (registry) => ({ ...buildTestParts(registry), none }) });
		await host.refresh();

		expect(host.facade(({ checkers }) => checkers).has(TICK)).toBe(true);
		expect(host.facade(() => none).has(TICK)).toBe(false);
	});
});
