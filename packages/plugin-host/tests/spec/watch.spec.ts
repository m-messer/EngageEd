import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLUGINS_CHANGED_CHANNEL } from "@engageed/shared";
import { type PluginsSubscriber, watchInstalledPlugins } from "../../src/index.js";
import { PLUGIN_CHECK_INTERVAL_MS } from "../../src/watch.js";
import { settle, useFakeClock } from "../support/plugins.js";

/*
 * F15, slice registry: when a process looks for changed plugins (ADR-016),
 * criterion S3. The host is only its refresh here; what a refresh does is
 * tested with the host, and a real Valkey in watch.live.spec.ts.
 */

/** A Valkey connection in memory: a subscription is confirmed at once unless a test says otherwise. */
class FakeSubscriber extends EventEmitter implements PluginsSubscriber {
	readonly subscribe = vi.fn(async (_channel: string): Promise<unknown> => 1);
	readonly unsubscribe = vi.fn(async (_channel: string): Promise<unknown> => 0);

	announce(message: string, channel = PLUGINS_CHANGED_CHANNEL): void {
		this.emit("message", channel, message);
	}
}

let subscriber: FakeSubscriber;
let refresh: ReturnType<typeof vi.fn<() => Promise<void>>>;

/** Starts watching, waits for the subscription, and forgets the refreshes so far. */
async function watching() {
	const watch = await watchInstalledPlugins({ refresh }, subscriber);
	await settle();
	refresh.mockClear();
	return watch;
}

beforeEach(() => {
	useFakeClock();
	subscriber = new FakeSubscriber();
	refresh = vi.fn(async () => undefined);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("starting to watch the installed plugins", () => {
	it("ends only once the first refresh has", async () => {
		let end = (): void => undefined;
		const ending = new Promise<void>((resolve) => {
			end = resolve;
		});
		refresh.mockImplementation(() => ending);
		let started = false;
		const starting = watchInstalledPlugins({ refresh }, subscriber).then(() => {
			started = true;
		});
		await settle();
		expect(refresh).toHaveBeenCalled();
		expect(started).toBe(false);

		end();
		await starting;
	});

	it("does not wait for a subscription that is slow, and refreshes again once it is confirmed", async () => {
		let confirm = (): void => undefined;
		subscriber.subscribe.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					confirm = resolve;
				}),
		);
		await watchInstalledPlugins({ refresh }, subscriber);
		await settle();
		expect(subscriber.subscribe).toHaveBeenCalledWith(PLUGINS_CHANGED_CHANNEL);
		refresh.mockClear();

		confirm();
		await settle();

		expect(refresh).toHaveBeenCalled();
	});
});

describe("watching the installed plugins", () => {
	it.each([
		["an announcement", JSON.stringify({ pluginId: "org.example.tick" })],
		["one that is not JSON", "{"],
		["one of another shape", JSON.stringify({ plugin: 1 })],
		["an empty one", ""],
	])("refreshes on %s", async (_what, message) => {
		await watching();

		subscriber.announce(message);
		await settle();

		expect(refresh).toHaveBeenCalledTimes(1);
	});

	it("ignores another channel's messages on the connection", async () => {
		await watching();

		subscriber.announce("{}", "engageed:other");
		await settle();

		expect(refresh).not.toHaveBeenCalled();
	});

	it("refreshes at every interval, with no announcement", async () => {
		await watching();

		await vi.advanceTimersByTimeAsync(PLUGIN_CHECK_INTERVAL_MS - 1);
		expect(refresh).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(refresh).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(2 * PLUGIN_CHECK_INTERVAL_MS);
		expect(refresh).toHaveBeenCalledTimes(3);
	});

	it("subscribes again when the connection comes back, and refreshes only once that is confirmed", async () => {
		await watching();
		subscriber.subscribe.mockClear();
		let confirm = (): void => undefined;
		subscriber.subscribe.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					confirm = resolve;
				}),
		);

		subscriber.emit("ready");
		await settle();
		expect(subscriber.subscribe).toHaveBeenCalledWith(PLUGINS_CHANGED_CHANNEL);
		// A refresh now would miss a change announced before the subscription is there.
		expect(refresh).not.toHaveBeenCalled();

		confirm();
		await settle();
		expect(refresh).toHaveBeenCalledTimes(1);
	});

	it("outlives a subscription that fails, checks at the interval meanwhile, and subscribes when the connection comes back", async () => {
		subscriber.subscribe.mockRejectedValueOnce(new Error("Connection is closed."));
		await watching();

		await vi.advanceTimersByTimeAsync(PLUGIN_CHECK_INTERVAL_MS);
		expect(refresh).toHaveBeenCalledTimes(1);

		subscriber.emit("ready");
		await settle();
		expect(refresh).toHaveBeenCalledTimes(2);
	});
});

describe("stopping the watch", () => {
	it("ends the timer, the subscription and its listeners, so nothing refreshes any more", async () => {
		const watch = await watching();

		watch.stop();
		subscriber.announce("{}");
		subscriber.emit("ready");
		await settle();
		await vi.advanceTimersByTimeAsync(3 * PLUGIN_CHECK_INTERVAL_MS);

		expect(refresh).not.toHaveBeenCalled();
		expect(subscriber.unsubscribe).toHaveBeenCalledWith(PLUGINS_CHANGED_CHANNEL);
		expect(vi.getTimerCount()).toBe(0);
		expect(subscriber.eventNames()).toEqual([]);
	});

	it("does not refresh for a subscription confirmed after it", async () => {
		let confirm = (): void => undefined;
		subscriber.subscribe.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					confirm = resolve;
				}),
		);
		const watch = await watching();

		watch.stop();
		confirm();
		await settle();

		expect(refresh).not.toHaveBeenCalled();
	});

	it("is safe while Valkey is down, and more than once", async () => {
		const watch = await watching();
		subscriber.unsubscribe.mockRejectedValue(new Error("Connection is closed."));

		watch.stop();
		watch.stop();
		await settle();

		expect(vi.getTimerCount()).toBe(0);
	});
});
