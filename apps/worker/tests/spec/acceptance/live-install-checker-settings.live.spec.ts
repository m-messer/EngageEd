import { eq, inArray } from "drizzle-orm";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { responses } from "@engageed/db";
import type { Session } from "@engageed/shared";
import { createPostgres, type Postgres } from "../../../../api/src/services/postgres";
import {
	checkerArguments,
	FAKE_CHECKER_HOST,
	type FakeChecker,
	serverCheckedArchive,
	startFakeChecker,
} from "../../../../api/tests/support/checker-settings";
import { createdOnceKnown, join, newCollection, openQuestion, sendAnswer, startSession } from "../../../../api/tests/support/classroom";
import type { SignedInInstructor } from "../../../../api/tests/support/collections";
import { newPublisher, trustedKeysText } from "../../../../api/tests/support/plugin-archives";
import { type CommandOutcome, runPluginCommand } from "../../../../api/tests/support/plugin-command";
import {
	type ApiProcess,
	type AppProcess,
	signInDirectly,
	startApi,
	startApp,
	START_TIMEOUT_MS,
	untilListening,
	valkeyDatabase,
	WITHIN_A_CHECK,
} from "../../../../api/tests/support/processes";
import { valkeyDatabaseOf } from "../../../../api/tests/support/valkey-databases";
import {
	closedPort,
	createMigratedTestDatabase,
	postgresAnswers,
	redisAnswers,
	resolveTestDatabaseUrl,
	resolveTestRedisUrl,
	servicesRequired,
} from "../../../../api/tests/support/services";

// F15, slice checker-settings: the running worker checks an installed
// checked type's answers with the checker its stored settings name, and with
// another once an admin changes them, with no restart (ADR-016), criterion
// C1, against live Postgres and Valkey. The API and the worker are processes
// started from their src/index.ts, and neither is given a CHECKER_TICK_*
// variable, as compose passes only the bundled checkers' variables. Each
// checker is a server this spec runs. The command is given a Valkey that does
// not answer, as announcing would reach every other spec's subscribers, so
// the processes find a change of settings at their periodic check.
//
// Creates and drops a throwaway database, and keeps to a logical database of
// Valkey of its own; skipped when either service does not answer, unless
// REQUIRE_TEST_SERVICES=1.
const resolved = resolveTestDatabaseUrl();
const VALKEY_DATABASE = valkeyDatabaseOf(import.meta.filename);
const redisUrl = valkeyDatabase(resolveTestRedisUrl(), VALKEY_DATABASE);
const reachable = resolved.url !== undefined && (await postgresAnswers(resolved.url)) && (await redisAnswers(redisUrl));

const TICK = "org.example.tick";
const publisher = newPublisher("example-2026", "org.example");

/** Polls every two seconds, each time with a new student's answer. */
const EVERY_OTHER_SECOND_WITHIN_A_CHECK = { timeout: WITHIN_A_CHECK.timeout, interval: 2000 };

describe.runIf(servicesRequired && !reachable)("installed checkers' settings in a running worker (Postgres and Valkey required)", () => {
	it("can reach the test services", () => {
		expect.fail("REQUIRE_TEST_SERVICES=1 but Postgres or Valkey did not answer");
	});
});

describe.skipIf(!reachable)("installed checkers' settings in a running worker", { timeout: 180_000 }, () => {
	let database: { url: string; drop: () => Promise<void> };
	let postgres: Postgres;
	let redis: Redis;
	let silentRedisUrl: string;
	let first: FakeChecker;
	let second: FakeChecker;
	let api: ApiProcess;
	let worker: AppProcess;
	let ada: SignedInInstructor;

	/** What every process of the deployment is given. */
	const environment = (): Record<string, string> => ({
		DATABASE_URL: database.url,
		REDIS_URL: redisUrl,
		PLUGIN_TRUSTED_KEYS: trustedKeysText([publisher]),
		PLUGIN_CHECKER_HOSTS: FAKE_CHECKER_HOST,
		RESULTS_BATCH_MS: "50",
	});

	/** Runs the plugins command as an admin beside the API, with Valkey out of reach. */
	function command(args: readonly string[], input?: Uint8Array): Promise<CommandOutcome> {
		return runPluginCommand(args, { input, env: { ...environment(), REDIS_URL: silentRedisUrl } });
	}

	function succeeded({ status, stdout, stderr }: CommandOutcome): string {
		expect(status, stderr).toBe(0);
		return stdout;
	}

	beforeAll(async () => {
		database = await createMigratedTestDatabase(resolved.url ?? "");
		postgres = createPostgres(database.url);
		redis = new Redis(redisUrl);
		silentRedisUrl = `redis://127.0.0.1:${await closedPort()}`;
		[first, second] = await Promise.all([startFakeChecker("first"), startFakeChecker("second")]);
		api = await startApi(environment());
		worker = startApp("worker", environment());
		await Promise.all([untilListening(api), worker.untilPrinted("Worker ready")]);
		ada = await signInDirectly(postgres, redis, "Ada");
	}, 2 * START_TIMEOUT_MS);

	afterAll(async () => {
		await Promise.all([api?.kill(), worker?.kill()]);
		// Only this spec uses this logical database, so what is in it is what its queues left.
		await redis?.flushdb();
		redis?.disconnect();
		await Promise.all([first?.close(), second?.close()]);
		await postgres?.close();
		await database?.drop();
	});

	/** Has a new student answer the question, and gives what the checker read back of each checked answer in the session so far. */
	async function canonicalsAfterAnotherAnswer(session: Session, questionId: string, count: { students: number }): Promise<unknown[]> {
		count.students += 1;
		const student = await join(api.url, session, `Student ${count.students}`);
		const sent = await sendAnswer(api.url, student, questionId, { type: TICK });
		expect(sent.status, sent.text).toBe(200);
		const rows = await postgres.db.select({ evaluation: responses.evaluation }).from(responses).where(eq(responses.sessionId, session.id));
		return rows.map(({ evaluation }) => (evaluation as { canonical?: unknown } | null)?.canonical);
	}

	it("C1: checks an installed type's answers with the checker its settings name, then with another once they change, with nothing restarted", async () => {
		const { bytes } = await serverCheckedArchive(TICK, publisher);
		succeeded(await command(["install", "-", ...checkerArguments({ URL: first.url })], bytes));
		const collectionId = await newCollection(api.url, ada);
		const question = await createdOnceKnown(api.url, ada, collectionId, { type: TICK, prompt: "Tick?", content: {} }, WITHIN_A_CHECK);
		const session = await startSession(api.url, ada, collectionId);
		const opened = await openQuestion(api.url, ada, session.id, question.id);
		expect(opened.status, opened.text).toBe(200);
		const count = { students: 0 };

		await expect.poll(() => canonicalsAfterAnotherAnswer(session, question.id, count), EVERY_OTHER_SECOND_WITHIN_A_CHECK).toContain("first");
		expect(first.calls.at(-1)).toEqual({ kind: "check", options: { URL: first.url } });

		succeeded(await command(["configure", TICK, ...checkerArguments({ URL: second.url, TOKEN: "for-the-second" })]));

		// Every answer here is the same, and the worker copies the check of an identical answer in the same session (ADR-013), so until the worker's periodic check has read the new settings, an answer in a session already checked would only copy the first checker's result. Each try is a new student in a new session.
		const laterSessionIds: string[] = [];
		async function canonicalsInANewSession(): Promise<unknown[]> {
			const laterCollectionId = await newCollection(api.url, ada);
			const laterQuestion = await createdOnceKnown(api.url, ada, laterCollectionId, { type: TICK, prompt: "Tick again?", content: {} }, WITHIN_A_CHECK);
			const laterSession = await startSession(api.url, ada, laterCollectionId);
			const laterOpened = await openQuestion(api.url, ada, laterSession.id, laterQuestion.id);
			expect(laterOpened.status, laterOpened.text).toBe(200);
			await canonicalsAfterAnotherAnswer(laterSession, laterQuestion.id, count);
			laterSessionIds.push(laterSession.id);
			const rows = await postgres.db.select({ evaluation: responses.evaluation }).from(responses).where(inArray(responses.sessionId, laterSessionIds));
			return rows.map(({ evaluation }) => (evaluation as { canonical?: unknown } | null)?.canonical);
		}

		await expect.poll(canonicalsInANewSession, EVERY_OTHER_SECOND_WITHIN_A_CHECK).toContain("second");
		expect(second.calls.at(-1)).toEqual({ kind: "check", options: { URL: second.url, TOKEN: "for-the-second" } });
		for (const process of [api, worker]) {
			expect(process.isRunning(), process.output()).toBe(true);
		}
		expect(worker.output()).not.toContain("for-the-second");
	});
});
