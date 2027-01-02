import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Redis } from "ioredis";
import { type CheckerFacade, CheckerRejectedError, CheckerTimeoutError, CheckerUnavailableError } from "@engageed/checkers";
import { participants, questionVersions, schema, sessionQuestions, sessions } from "@engageed/db";
import { callPlugin } from "@engageed/plugin-host";
import { type PreviewAnswerResponse, previewAnswerResponseSchema, UNREADABLE_ANSWER, UNSUPPORTED_ANSWER } from "@engageed/shared";
import { installedRegistry, type ServerRegistry } from "../registry";
import type { ParticipantClaims } from "./participant-tokens";
import { queryFailure } from "./pg-errors";
import { QuestionTypeUnavailableError, readStoredContent } from "./questions";
import { ParticipantNotFoundError, QuestionClosedError } from "./responses";
import { isQaSlotType } from "./session-qa";

/**
 * The question on screen is of a type with no checker, so there is nothing
 * to read an answer with (ADR-014, amended by ADR-015), or it is a Q&A slot,
 * which takes no answers (F18).
 */
export class PreviewNotSupportedError extends Error {
	constructor() {
		super("question has no checker");
		this.name = "PreviewNotSupportedError";
	}
}

/** What a student's answer is previewed with: the question's type and the settings its checker part reads from the content on screen. */
export type PreviewTarget = { type: string; settings: unknown };

/**
 * How a question's checker reads the maths a student is typing (ADR-014). It
 * trusts the claims it is given: the route verifies the participant token
 * first. It stores nothing in Postgres, queues nothing and emits nothing.
 */
export type AnswerPreviewService = {
	/**
	 * Throws `ParticipantNotFoundError`, `QuestionClosedError` (the question is
	 * not the open question of the participant's live session),
	 * `QuestionTypeUnavailableError`, `StoredQuestionNeedsNewerPluginError` or
	 * `PreviewNotSupportedError`. Otherwise `read`, `unreadable` or, when the
	 * checker timed out or is unavailable, `unchecked`.
	 */
	preview(claims: ParticipantClaims, questionId: string, latex: string): Promise<PreviewAnswerResponse>;
};

export type AnswerPreviewOptions = {
	db: NodePgDatabase<typeof schema>;
	/** The preview facade: the only caller of a checker's `preview`. */
	checkers: CheckerFacade;
	/** A request connection, for the cache of outcomes. */
	redis: Redis;
	log?: (message: string) => void;
	/** The installed plugins; the registry of the bundled `PLUGINS` when left out. */
	registry?: ServerRegistry;
};

const SERVICE = "answer-preview";
const CACHE_KEY_PREFIX = "engageed:preview:";
const CACHE_SECONDS = 10 * 60;

/** A stored outcome that still fits the contract, and is one worth keeping; anything else is a miss. */
export function parseCached(value: string | null): PreviewAnswerResponse | undefined {
	if (value === null) {
		return undefined;
	}
	let json: unknown;
	try {
		json = JSON.parse(value);
	} catch {
		return undefined;
	}
	const parsed = previewAnswerResponseSchema.safeParse(json);
	return parsed.success && parsed.data.status !== "unchecked" ? parsed.data : undefined;
}

export type PreviewCache = {
	/**
	 * The outcome of previewing `latex` for `target` in a session: cached if
	 * the same session has had it read, else the checker's, which is then kept
	 * unless the checker could not answer. A session never sees another's.
	 */
	read(sessionId: string, target: PreviewTarget, latex: string): Promise<PreviewAnswerResponse>;
};

export function createPreviewCache({
	checkers,
	redis,
	log = () => undefined,
}: Pick<AnswerPreviewOptions, "checkers" | "redis" | "log">): PreviewCache {
	/** The cached outcome, or undefined on a miss or any failure of the cache; the key is never logged. */
	async function cachedOutcome(key: string): Promise<PreviewAnswerResponse | undefined> {
		try {
			return parseCached(await redis.get(key));
		} catch {
			log(`${SERVICE}: the cache could not be read; treated as a miss`);
			return undefined;
		}
	}

	async function remember(key: string, outcome: PreviewAnswerResponse): Promise<void> {
		try {
			await redis.set(key, JSON.stringify(outcome), "EX", CACHE_SECONDS);
		} catch {
			log(`${SERVICE}: the cache could not be written`);
		}
	}

	return {
		async read(sessionId, target, latex) {
			const trimmed = latex.trim();
			const digest = createHash("sha256")
				.update(JSON.stringify([sessionId, target.type, target.settings, trimmed]))
				.digest("hex");
			const key = `${CACHE_KEY_PREFIX}${digest}`;
			const cached = await cachedOutcome(key);
			if (cached !== undefined) {
				return cached;
			}
			let outcome: PreviewAnswerResponse;
			try {
				const read = await checkers.preview(target.type, trimmed, target.settings);
				// The checker's reading goes to the student as the preview's latex, the wire's name for it.
				const parsed = previewAnswerResponseSchema.safeParse({ status: "read", latex: read.reading });
				// A read-back the contract refuses is one the checker could not give us.
				outcome = parsed.success ? parsed.data : { status: "unchecked" };
			} catch (error) {
				if (error instanceof CheckerRejectedError) {
					outcome = { status: "unreadable", reason: error.unsupportedForm ? UNSUPPORTED_ANSWER : UNREADABLE_ANSWER };
				} else if (error instanceof CheckerTimeoutError || error instanceof CheckerUnavailableError) {
					// The facade has logged which; the student may still send the answer.
					return { status: "unchecked" };
				} else {
					throw error;
				}
			}
			if (outcome.status !== "unchecked") {
				await remember(key, outcome);
			}
			return outcome;
		},
	};
}

export function createAnswerPreviewService({
	db,
	checkers,
	redis,
	log = () => undefined,
	registry = installedRegistry(),
}: AnswerPreviewOptions): AnswerPreviewService {
	/** The type and the stored content of the version on screen, or what to refuse with. */
	async function onScreen({ participantId, sessionId }: ParticipantClaims, questionId: string) {
		let row;
		try {
			[row] = await db
				.select({
					status: sessions.status,
					currentQuestionId: sessions.currentQuestionId,
					questionClosed: sessions.questionClosed,
					questionVersionId: questionVersions.id,
					type: questionVersions.type,
					content: questionVersions.content,
					contentVersion: questionVersions.contentVersion,
				})
				.from(participants)
				.innerJoin(sessions, eq(sessions.id, participants.sessionId))
				.leftJoin(
					sessionQuestions,
					and(eq(sessionQuestions.sessionId, sessions.id), eq(sessionQuestions.questionId, questionId)),
				)
				.leftJoin(questionVersions, eq(questionVersions.id, sessionQuestions.questionVersionId))
				.where(and(eq(participants.id, participantId), eq(participants.sessionId, sessionId)));
		} catch (error) {
			throw queryFailure(SERVICE, "lookup", error);
		}
		if (row === undefined) {
			throw new ParticipantNotFoundError();
		}
		const open = row.status === "live" && row.currentQuestionId === questionId && !row.questionClosed;
		if (!open || row.type === null) {
			throw new QuestionClosedError();
		}
		const plugin = registry.plugin(row.type);
		if (plugin === undefined) {
			throw new QuestionTypeUnavailableError();
		}
		if (plugin.checked === undefined || isQaSlotType(registry, row.type)) {
			throw new PreviewNotSupportedError();
		}
		const content = readStoredContent(registry, {
			id: row.questionVersionId ?? questionId,
			type: row.type,
			contentVersion: row.contentVersion ?? undefined,
			content: row.content,
		});
		const { checked } = plugin;
		const settings = callPlugin(row.type, "preparing a preview", () => checked.previewSettings(content));
		return { type: row.type, settings } satisfies PreviewTarget;
	}

	const cache = createPreviewCache({ checkers, redis, log });
	return {
		async preview(claims, questionId, latex) {
			const target = await onScreen(claims, questionId);
			return cache.read(claims.sessionId, target, latex);
		},
	};
}
