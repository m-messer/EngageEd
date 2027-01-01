import { HOST_KIT, type HostKit } from "@engageed/plugin-sdk/web";
import { mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import { defineComponent, h } from "vue";
import { createVuetify } from "vuetify";
import MathsExpressionResults from "../../../src/components/MathsExpressionResults.vue";
import { testHostKit } from "../../support/hostKit.js";

/*
 * F19 "presenter view": a maths expression question's results are the kit's GroupedResults,
 * which honours showCorrect and groupLimit (ADR-017). The plugin's results
 * component passes both through as it was given them, and the question's own
 * number of groups beside them, so the projector can hide which groups are
 * correct and show only the largest. Given neither, it passes neither, so the
 * instructor's page keeps GroupedResults' own defaults: correct groups marked
 * and the "Groups to show" field. The kit's GroupedResults here is a stand-in
 * that keeps the props it is given, which is what these specs read.
 */

const UUID = "00000000-0000-4000-8000-000000000001";

/** The props each stand-in GroupedResults was given, in the order they mounted. */
const received: Record<string, unknown>[] = [];

// Its props have no type, so that Vue does not turn an absent boolean into false.
const recordingGroupedResults = defineComponent({
	props: {
		results: { default: undefined },
		maxGroups: { default: undefined },
		idPrefix: { default: undefined },
		showCorrect: { default: undefined },
		groupLimit: { default: undefined },
	},
	setup(props) {
		received.push(props);
		return () => h("span");
	},
});

const recordingKit: HostKit = { ...testHostKit, components: { ...testHostKit.components, GroupedResults: recordingGroupedResults } };

const question = {
	id: UUID,
	type: "io.github.m-messer.engageed.maths-expression",
	prompt: "A prompt.",
	explanation: "",
	position: 0,
	content: { maxGroups: 4 },
};

const results = {
	type: "io.github.m-messer.engageed.maths-expression",
	sessionId: UUID,
	questionId: UUID,
	version: 1,
	responseCount: 0,
	groups: [],
	otherCount: 0,
	checkingCount: 0,
	uncheckedCount: 0,
};

const mounted: VueWrapper[] = [];

afterEach(() => {
	for (const wrapper of mounted.splice(0)) {
		wrapper.unmount();
	}
	received.splice(0);
});

/** Mounts the results with the props the projector or the instructor's page gives, and the props GroupedResults got. */
function mountResults(extra: Record<string, unknown>): Record<string, unknown> {
	const wrapper = mount(MathsExpressionResults, {
		props: { question, results, idPrefix: "results", ...extra } as never,
		global: { plugins: [createVuetify()], provide: { [HOST_KIT]: recordingKit } },
	});
	mounted.push(wrapper);
	expect(received).toHaveLength(1);
	return received[0];
}

describe("A maths expression question's results on the projector (F19)", () => {
	it("passes showCorrect false through to GroupedResults", () => {
		const props = mountResults({ showCorrect: false });

		expect(props.showCorrect).toBe(false);
	});

	it("passes showCorrect true through to GroupedResults", () => {
		const props = mountResults({ showCorrect: true });

		expect(props.showCorrect).not.toBe(false);
	});

	it("passes groupLimit through to GroupedResults, beside the question's own number of groups", () => {
		const props = mountResults({ groupLimit: 2 });

		expect(props.groupLimit).toBe(2);
		expect(props.maxGroups).toBe(4);
	});

	it("passes both together, as the projector gives them before the answer is revealed", () => {
		const props = mountResults({ showCorrect: false, groupLimit: 3 });

		expect(props.showCorrect).toBe(false);
		expect(props.groupLimit).toBe(3);
		expect(props.results).toEqual(results);
		expect(props.idPrefix).toBe("results");
	});

	it("passes the new value on when showCorrect turns true, as when the instructor reveals the answer", async () => {
		mountResults({ showCorrect: false, groupLimit: 3 });

		await mounted[0].setProps({ showCorrect: true } as never);

		expect(received[0].showCorrect).toBe(true);
	});

	it("given neither, as on the instructor's page, never hides correctness and sets no limit", () => {
		const props = mountResults({});

		expect(props.showCorrect).not.toBe(false);
		expect(props.groupLimit).toBeUndefined();
		expect(props.maxGroups).toBe(4);
	});
});
