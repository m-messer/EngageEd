import { randomBytes } from "node:crypto";
import type { Redis } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { collectionResponseSchema, presenterCodeResponseSchema, presenterWatchAckSchema, sessionResponseSchema } from "@engageed/shared";
import type { Realtime as SourceRealtime } from "../../src/realtime";
import { installedRegistry } from "../../src/registry";
import { createPresentersRouter, type PresenterEvents, type PresentersRouterOptions } from "../../src/routes/presenters";
import { createPresenterScreenService } from "../../src/services/presenter-screen";
import { createPresenterStore } from "../../src/services/presenters";
import { createPostgres, type Postgres } from "../../src/services/postgres";
import { createRequestRedisConnection } from "../../src/services/redis";
import { createFakeOidc } from "../support/auth";
import { signIn, type SignedInInstructor } from "../support/collections";
import { http, loadLiveSessionSeams, type Replica, startReplica, watcher, type Watcher } from "../support/live-sessions";
import { loadParticipantSeams, participantToken } from "../support/participants";
import { pairProjector, PRESENTER_COOKIE_NAME } from "../support/presenters";
import { createQuestion, mcqInput } from "../support/questions";
import {
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../support/services";

// A device that pairs again while a tab of it is still watching with the old
// row (ADR-017, "Disconnecting"): that tab's socket is told it is
// disconnected and dropped, on whichever replica it is, as a disconnect
// does. Skipped when Postgres or Valkey does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const redisUrl = resolveTestRedisUrl();
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

type Recorded = { event: string; payload?: unknown };

describe.skipIf(!reachable && !servicesRequired)("pairing again drops the old row's sockets, against live Postgres and two replicas on Valkey", () => {
	const keyPrefix = `engageed:presenter-repair:${randomBytes(4).toString("hex")}:`;
	const connections: Redis[] = [];
	const replicas: Replica[] = [];
	const watchers: Watcher[] = [];
	const oidc = createFakeOidc();
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let left: Replica;
	let right: Replica;
	let ada: SignedInInstructor;

	beforeAll(async () => {
		const seams = await loadLiveSessionSeams();
		const participants = await loadParticipantSeams();
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		const redis = createRequestRedisConnection(redisUrl, "presenter-repair-spec");
		connections.push(redis);
		for (let index = 0; index < 2; index++) {
			// Each replica's router tells that replica's realtime, which exists only once startReplica has made it.
			const bound: { replica?: Replica } = {};
			const events: PresenterEvents = {
				presentersDisconnected: (presenterIds) => (bound.replica?.realtime as unknown as SourceRealtime).presentersDisconnected(presenterIds),
			};
			const presenter = {
				presenters: createPresenterStore(postgres.db, { redis, keyPrefix }),
				screens: createPresenterScreenService(postgres.db, {
					registry: installedRegistry(),
					resultsQueue: { notify: async () => undefined, version: async () => 0 },
					log: () => undefined,
				}),
				createPresentersRouter: (options: object) => createPresentersRouter({ ...(options as PresentersRouterOptions), events }),
			};
			bound.replica = await startReplica({ postgres, redisUrl, keyPrefix, oidc, seams, connections, realtimeRedis: true, participants, presenter });
			replicas.push(bound.replica);
		}
		[left, right] = replicas;
		ada = await signIn(left.app, oidc, "Ada");
	});

	afterAll(async () => {
		for (const opened of watchers.splice(0)) {
			opened.close();
		}
		await Promise.all(replicas.map((replica) => replica.close()));
		const keys = connections[0] ? await connections[0].keys(`${keyPrefix}*`) : [];
		if (keys.length > 0) {
			await connections[0].del(...keys);
		}
		await Promise.all(connections.map((connection) => connection.quit()));
		await postgres?.close();
		await database?.drop();
	});

	/** A live session of a new collection of Ada's with one MCQ. */
	async function liveSession(title: string) {
		const created = await http(left).post("/api/collections").set("Cookie", ada.cookie).send({ title }).expect(201);
		const collectionId = collectionResponseSchema.parse(created.body).collection.id;
		await createQuestion(left.app, ada, collectionId, mcqInput("First?"));
		const started = await http(left).post(`/api/collections/${collectionId}/sessions`).set("Cookie", ada.cookie).send({});
		expect(started.status, started.text).toBe(201);
		return sessionResponseSchema.parse(started.body).session;
	}

	/** A socket of `replica` whose presenter:watch was acked, recording every event and its disconnect. */
	async function presenting(replica: Replica, cookie: string) {
		const opened = await watcher(replica.url, { cookie });
		watchers.push(opened);
		const received: Recorded[] = [];
		opened.socket.onAny((event: string, payload: unknown) => received.push({ event, payload }));
		opened.socket.on("disconnect", (reason) => received.push({ event: "disconnect", payload: reason }));
		const ack = presenterWatchAckSchema.parse(await opened.presenterWatch());
		expect(ack.ok, JSON.stringify(ack)).toBe(true);
		return { ...opened, received };
	}

	/** Resolves once `received` holds an event named `event`, or rejects after `ms`. */
	async function eventually(received: Recorded[], event: string, ms = 4000) {
		const deadline = Date.now() + ms;
		while (!received.some((entry) => entry.event === event)) {
			if (Date.now() > deadline) {
				throw new Error(`no ${event} within ${ms}ms; got ${JSON.stringify(received.map((entry) => entry.event))}`);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}

	/** Pairs through `replica` with a new code of `sessionId`, sending the device's old cookie; its new cookie. */
	async function pairAgain(replica: Replica, sessionId: string, oldCookie: string) {
		const issued = await http(replica).post(`/api/sessions/${sessionId}/presenter-codes`).set("Cookie", ada.cookie).send({});
		expect(issued.status, issued.text).toBe(201);
		const paired = await request(replica.url)
			.post("/api/presenters")
			.set("Cookie", oldCookie)
			.send({ code: presenterCodeResponseSchema.parse(issued.body).code });
		expect(paired.status, paired.text).toBe(204);
		const token = participantToken(paired, PRESENTER_COOKIE_NAME);
		expect(token).toBeDefined();
		return `${PRESENTER_COOKIE_NAME}=${token}`;
	}

	it("tells the old row's sockets on both replicas presenter:disconnected, then drops them; another projector stays", async () => {
		const first = await liveSession("Week 12");
		const second = await liveSession("Week 13");
		const oldCookie = await pairProjector(left.url, ada.cookie, first.id);
		const oldTabs = [await presenting(left, oldCookie), await presenting(right, oldCookie)];
		const neighbour = await presenting(right, await pairProjector(left.url, ada.cookie, first.id));

		const newCookie = await pairAgain(right, second.id, oldCookie);

		for (const [index, tab] of oldTabs.entries()) {
			await eventually(tab.received, "disconnect");
			expect(tab.received, `tab ${index}`).toEqual([
				{ event: "presenter:disconnected", payload: undefined },
				{ event: "disconnect", payload: "io server disconnect" },
			]);
		}
		expect(neighbour.socket.connected).toBe(true);
		expect(neighbour.received).toEqual([]);
		await presenting(left, newCookie);
	});
});
