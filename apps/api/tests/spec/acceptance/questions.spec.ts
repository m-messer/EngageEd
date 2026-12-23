import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request, { type Response } from "supertest";
import type { Express } from "express";
import { z } from "zod";
import { collectionSchema, createQuestionRequestSchema, errorResponseSchema, MAX_QUESTIONS_PER_COLLECTION, questionEnvelopeSchema, reorderQuestionsRequestSchema, type QuestionEnvelope as Question } from "@engageed/shared";
import { mcqContentSchema, mcqOptionSchema, mcqQuestionInputSchema, mcqQuestionSchema } from "@engageed/plugin-mcq";
import { COLLECTION_NOT_FOUND } from "../../../src/routes/collections";
import {
	QUESTION_LIMIT_REACHED,
	QUESTION_NOT_FOUND,
	QUESTION_OPEN_NO_DELETE,
	QUESTION_OPEN_NO_EDIT,
	QUESTION_TYPE_CHANGED,
	QUESTIONS_CHANGED,
} from "../../../src/routes/questions";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { createQuestionsTestApp } from "../../support/questions";

// Acceptance tests for F5 "MCQ authoring" (API), written from the acceptance
// criteria. Each describe block names the criterion it checks. The app is the
// real one (createApp, the auth service, the collections and questions
// routers and the question-type registry) over the in-memory stores in
// tests/support; the live variant (questions.live.spec.ts) runs the flows
// against Postgres and two API replicas, and is what proves the SQL: the
// position arithmetic, the cap, the response and session locks and the
// collection's updatedAt.

/** The shared response schemas, strict at every level, so an extra field fails. MCQ is the only type. */
const strictQuestion = mcqQuestionSchema
	.extend({ content: mcqContentSchema.extend({ options: z.array(mcqOptionSchema.strict()).min(2).max(10) }).strict() })
	.strict();
const strictQuestionResponse = z.object({ question: strictQuestion }).strict();
const strictListResponse = z.object({ questions: z.array(strictQuestion) }).strict();
const strictCollectionResponse = z.object({ collection: collectionSchema.strict() }).strict();

const base = (collectionId: string) => `/api/collections/${collectionId}/questions`;
const one = (collectionId: string, questionId: string) => `${base(collectionId)}/${questionId}`;

type Body = unknown;

function withCookie(req: request.Test, cookie?: string) {
	return cookie ? req.set("Cookie", cookie) : req;
}

const list = (app: Express, cid: string, cookie?: string) => withCookie(request(app).get(base(cid)), cookie);
const create = (app: Express, cid: string, body: Body, cookie?: string) =>
	withCookie(request(app).post(base(cid)), cookie).send(body as object);
const read = (app: Express, cid: string, qid: string, cookie?: string) => withCookie(request(app).get(one(cid, qid)), cookie);
const replace = (app: Express, cid: string, qid: string, body: Body, cookie?: string) =>
	withCookie(request(app).put(one(cid, qid)), cookie).send(body as object);
const remove = (app: Express, cid: string, qid: string, cookie?: string) =>
	withCookie(request(app).delete(one(cid, qid)), cookie).set("Content-Type", "application/json").send({});
const reorder = (app: Express, cid: string, body: Body, cookie?: string) =>
	withCookie(request(app).put(`${base(cid)}/order`), cookie).send(body as object);

function expectJsonError(res: Response, status: number, message?: string) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(res.text).not.toMatch(/<html|<!doctype|<pre>|at .*\.ts:/i);
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
	if (message !== undefined) {
		expect(res.body.error).toBe(message);
	}
}

/**
 * The first message the contract gives for `body`: what the API must answer
 * with. The shared request schema is an envelope (ADR-015), so it gives the
 * message only for what core owns; an envelope of a type no installed plugin
 * provides is "Unknown question type.", and an MCQ's own part is the MCQ
 * plugin's schema to refuse.
 */
function contractMessage(body: unknown): string {
	const envelope = createQuestionRequestSchema.safeParse(body);
	if (!envelope.success) {
		return envelope.error.issues[0]?.message ?? "";
	}
	if (envelope.data.type !== "io.github.m-messer.engageed.mcq") {
		return "Unknown question type.";
	}
	const parsed = mcqQuestionInputSchema.safeParse(body);
	expect(parsed.success, "the case is invalid by the contract").toBe(false);
	return parsed.error?.issues[0]?.message ?? "";
}

/** A clock the test moves forward. */
function clock(start = Date.parse("2026-11-17T09:00:00Z")) {
	let now = start;
	return { now: () => now, tick: (ms = 1000) => void (now += ms) };
}

type Opt = { id?: string; text: string; correct: boolean };
const mcq = (prompt: string, options: Opt[]) => ({ type: "io.github.m-messer.engageed.mcq", prompt, content: { options } });
const opts = (n: number, correct: (i: number) => boolean = (i) => i === 0): Opt[] =>
	Array.from({ length: n }, (_, i) => ({ text: `Option ${i + 1}`, correct: correct(i) }));

async function setup(options: Parameters<typeof createQuestionsTestApp>[0] = {}) {
	const test = createQuestionsTestApp(options);
	const ada = await signIn(test.app, test.oidc, "Ada");
	const bob = await signIn(test.app, test.oidc, "Bob");
	const collection = async (who: SignedInInstructor, title = "Week 1") =>
		strictCollectionResponse.parse(
			(await request(test.app).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201)).body,
		).collection;
	const made = async (who: SignedInInstructor, cid: string, body: Body = mcq("Which is a vector?", opts(3))) => {
		const res = await create(test.app, cid, body, who.cookie);
		expect(res.status, res.text).toBe(201);
		return strictQuestionResponse.parse(res.body).question;
	};
	const listed = async (who: SignedInInstructor, cid: string) =>
		strictListResponse.parse((await list(test.app, cid, who.cookie).expect(200)).body).questions;
	return { ...test, ada, bob, collection, made, listed };
}

const isUuid = (value: string) => z.uuid().safeParse(value).success;

describe("AC1: an instructor creates an MCQ in their own collection", () => {
	it("answers 201 { question } valid against questionEnvelopeSchema, with server-assigned option ids, appended last", async () => {
		const { app, ada, collection, made, listed } = await setup();
		const c = await collection(ada);

		const res = await create(app, c.id, mcq("Which of these is a vector?", opts(3)), ada.cookie);
		expect(res.status).toBe(201);
		expect(questionEnvelopeSchema.safeParse(res.body.question).success).toBe(true);
		const first = strictQuestionResponse.parse(res.body).question;
		expect(first).toMatchObject({ type: "io.github.m-messer.engageed.mcq", collectionId: c.id, position: 0, prompt: "Which of these is a vector?", hasResponses: false });
		expect(isUuid(first.id)).toBe(true);
		expect(first.createdAt).toBe(first.updatedAt);
		const ids = first.content.options.map((o) => o.id);
		expect(ids.every(isUuid)).toBe(true);
		expect(new Set(ids).size).toBe(3);
		expect(first.content.options.map(({ text, correct }) => ({ text, correct }))).toEqual(opts(3));

		const second = await made(ada, c.id);
		const third = await made(ada, c.id);
		expect([second.position, third.position]).toEqual([1, 2]);
		expect((await listed(ada, c.id)).map((q) => q.id)).toEqual([first.id, second.id, third.id]);
	});

	it.each([
		["none correct (a poll)", opts(4, () => false)],
		["all correct", opts(4, () => true)],
		["some correct", opts(4, (i) => i % 2 === 1)],
	])("accepts %s", async (_label, options) => {
		const { ada, collection, made } = await setup();
		const c = await collection(ada);
		const q = await made(ada, c.id, mcq("Pick", options));
		expect(q.content.options.map((o) => o.correct)).toEqual(options.map((o) => o.correct));
	});

	it("accepts the boundaries: a 1-character and a 2000-character prompt, 2 and 10 options, 1- and 500-character option text", async () => {
		const { ada, collection, made } = await setup();
		const c = await collection(ada);
		const short = await made(ada, c.id, mcq("?", [{ text: "a", correct: true }, { text: "b", correct: false }]));
		expect(short.prompt).toBe("?");
		expect(short.content.options).toHaveLength(2);

		const long = "p".repeat(2000);
		const tenth = "o".repeat(500);
		const big = await made(ada, c.id, mcq(long, [...opts(9), { text: tenth, correct: false }]));
		expect(big.prompt).toBe(long);
		expect(big.content.options).toHaveLength(10);
		expect(big.content.options[9].text).toBe(tenth);
	});

	it("normalises the prompt: trimmed, line breaks kept, Windows line endings as \\n; 2000 counted after that", async () => {
		const { ada, collection, made } = await setup();
		const c = await collection(ada);
		const q = await made(ada, c.id, mcq("  Line one\r\nLine two\rLine three  ", opts(2)));
		expect(q.prompt).toBe("Line one\nLine two\nLine three");
		const padded = await made(ada, c.id, mcq(`   ${"x".repeat(2000)}   `, opts(2)));
		expect(padded.prompt).toHaveLength(2000);
	});

	it("ignores client-chosen ids, position, collection and timestamps: the server assigns them", async () => {
		const time = clock();
		const { app, ada, collection, made, questions } = await setup({ now: time.now });
		const c = await collection(ada);
		const other = await collection(ada, "Other");
		await made(ada, c.id);
		const chosen = randomUUID();
		const chosenOption = randomUUID();
		const res = await create(
			app,
			c.id,
			{
				...mcq("Mine", [{ id: chosenOption, text: "A", correct: true }, { text: "B", correct: false }]),
				id: chosen,
				position: 0,
				collectionId: other.id,
				hasResponses: true,
				createdAt: "2000-01-01T00:00:00.000Z",
				updatedAt: "2000-01-01T00:00:00.000Z",
			},
			ada.cookie,
		);
		expect([201, 400]).toContain(res.status);
		if (res.status === 400) {
			expectJsonError(res, 400);
			expect(questions.all()).toHaveLength(1);
			return;
		}
		const q = strictQuestionResponse.parse(res.body).question;
		expect(q.id).not.toBe(chosen);
		expect(q.content.options[0].id).not.toBe(chosenOption);
		expect(q).toMatchObject({ position: 1, collectionId: c.id, hasResponses: false });
		expect(q.createdAt).toBe(new Date(time.now()).toISOString());
		expectJsonError(await read(app, c.id, chosen, ada.cookie), 404, QUESTION_NOT_FOUND);
	});
});

describe("AC2: the list returns every question in position order; one question can be read by id", () => {
	it("lists with contiguous positions from 0 and reads each by id", async () => {
		const { app, ada, collection, made, listed } = await setup();
		const c = await collection(ada);
		expect(await listed(ada, c.id)).toEqual([]);
		const made5 = [];
		for (let i = 0; i < 5; i++) {
			made5.push(await made(ada, c.id, mcq(`Q${i}`, opts(2))));
		}

		const all = await listed(ada, c.id);
		expect(all.map((q) => q.prompt)).toEqual(["Q0", "Q1", "Q2", "Q3", "Q4"]);
		expect(all.map((q) => q.position)).toEqual([0, 1, 2, 3, 4]);
		for (const q of made5) {
			const got = strictQuestionResponse.parse((await read(app, c.id, q.id, ada.cookie).expect(200)).body);
			expect(got.question).toEqual(q);
		}
	});

	it("lists only the questions of that collection", async () => {
		const { ada, collection, made, listed } = await setup();
		const a = await collection(ada, "A");
		const b = await collection(ada, "B");
		const qa = await made(ada, a.id);
		const qb = await made(ada, b.id);
		expect((await listed(ada, a.id)).map((q) => q.id)).toEqual([qa.id]);
		expect((await listed(ada, b.id)).map((q) => q.id)).toEqual([qb.id]);
		expect(qb.position).toBe(0);
	});

	it("does not find a question through another collection of the same owner", async () => {
		const { app, ada, collection, made } = await setup();
		const a = await collection(ada, "A");
		const b = await collection(ada, "B");
		const qa = await made(ada, a.id);
		expectJsonError(await read(app, b.id, qa.id, ada.cookie), 404, QUESTION_NOT_FOUND);
		expectJsonError(await replace(app, b.id, qa.id, mcq("Moved", opts(2)), ada.cookie), 404, QUESTION_NOT_FOUND);
		expectJsonError(await remove(app, b.id, qa.id, ada.cookie), 404, QUESTION_NOT_FOUND);
		await read(app, a.id, qa.id, ada.cookie).expect(200);
	});
});

describe("AC3: replace stores the whole new question", () => {
	it("keeps the ids of options sent back, drops options left out, gives new options new ids, keeps position and createdAt", async () => {
		const time = clock();
		const { app, ada, collection, made } = await setup({ now: time.now });
		const c = await collection(ada);
		await made(ada, c.id);
		const q = await made(ada, c.id, mcq("Original", opts(4)));
		const [o1, o2, o3] = q.content.options;
		time.tick();

		const res = await replace(
			app,
			c.id,
			q.id,
			mcq("Replaced", [
				{ id: o3.id, text: "Third, now first", correct: true },
				{ text: "Brand new", correct: false },
				{ id: o1.id.toUpperCase(), text: "First, upper-case id", correct: false },
			]),
			ada.cookie,
		);
		expect(res.status, res.text).toBe(200);
		const updated = strictQuestionResponse.parse(res.body).question;
		expect(updated).toMatchObject({ id: q.id, position: 1, prompt: "Replaced", createdAt: q.createdAt, collectionId: c.id });
		expect(Date.parse(updated.updatedAt)).toBeGreaterThan(Date.parse(q.updatedAt));
		const [n1, n2, n3] = updated.content.options;
		expect(updated.content.options).toHaveLength(3);
		expect(n1).toEqual({ id: o3.id, text: "Third, now first", correct: true });
		expect(n3).toEqual({ id: o1.id, text: "First, upper-case id", correct: false });
		expect(isUuid(n2.id)).toBe(true);
		expect([o1.id, o2.id, o3.id, q.content.options[3].id]).not.toContain(n2.id);
		expect(updated.content.options.map((o) => o.id)).not.toContain(o2.id);

		const got = strictQuestionResponse.parse((await read(app, c.id, q.id, ada.cookie).expect(200)).body).question;
		expect(got).toEqual(updated);
	});

	it("can mark every option correct, then none", async () => {
		const { app, ada, collection, made } = await setup();
		const c = await collection(ada);
		const q = await made(ada, c.id);
		const all = q.content.options.map((o) => ({ ...o, correct: true }));
		const r1 = strictQuestionResponse.parse((await replace(app, c.id, q.id, mcq(q.prompt, all), ada.cookie).expect(200)).body);
		expect(r1.question.content.options.every((o) => o.correct)).toBe(true);
		const none = q.content.options.map((o) => ({ ...o, correct: false }));
		const r2 = strictQuestionResponse.parse((await replace(app, c.id, q.id, mcq(q.prompt, none), ada.cookie).expect(200)).body);
		expect(r2.question.content.options.some((o) => o.correct)).toBe(false);
		expect(r2.question.content.options.map((o) => o.id)).toEqual(q.content.options.map((o) => o.id));
	});

	it("refuses a change of type with 400 and leaves the question as it was", async () => {
		const { app, ada, collection, made } = await setup();
		const c = await collection(ada);
		const q = await made(ada, c.id);
		for (const type of ["truefalse", "text", "MCQ"]) {
			const res = await replace(app, c.id, q.id, { type, prompt: "Changed", content: { options: opts(2) } }, ada.cookie);
			expectJsonError(res, 400);
			// With one registered type the contract refuses any other `type` before the
			// store sees it ("Unknown question type."); a known other type would get
			// QUESTION_TYPE_CHANGED. Either way it is refused.
			expect([QUESTION_TYPE_CHANGED, "Unknown question type."]).toContain(res.body.error);
		}
		expect(strictQuestionResponse.parse((await read(app, c.id, q.id, ada.cookie).expect(200)).body).question).toEqual(q);
	});

	it("refuses an option id that is not one of this question's options, and changes nothing", async () => {
		const { app, ada, bob, collection, made } = await setup();
		const c = await collection(ada);
		const q = await made(ada, c.id);
		const sibling = await made(ada, c.id);
		const bobs = await made(bob, (await collection(bob)).id);
		const keep = q.content.options[0];
		const outcomes: Array<{ label: string; status: number; json: boolean }> = [];

		for (const [label, foreignId] of [
			["a made-up id", randomUUID()],
			["an option id of another question in the same collection", sibling.content.options[0].id],
			["an option id of another instructor's question", bobs.content.options[0].id],
			["the question's own id", q.id],
		] as const) {
			const res = await replace(
				app,
				c.id,
				q.id,
				mcq("Changed", [{ id: keep.id, text: keep.text, correct: keep.correct }, { id: foreignId, text: "Smuggled", correct: false }]),
				ada.cookie,
			);
			outcomes.push({ label, status: res.status, json: errorResponseSchema.safeParse(res.body).success });
		}
		expect(outcomes).toEqual(outcomes.map(({ label }) => ({ label, status: 400, json: true })));
		expect(strictQuestionResponse.parse((await read(app, c.id, q.id, ada.cookie).expect(200)).body).question).toEqual(q);
		expect(strictQuestionResponse.parse((await read(app, c.id, sibling.id, ada.cookie).expect(200)).body).question).toEqual(sibling);
	});

	it("refuses the same option id twice, also in different letter case", async () => {
		const { app, ada, collection, made } = await setup();
		const c = await collection(ada);
		const q = await made(ada, c.id);
		const id = q.content.options[0].id;
		for (const second of [id, id.toUpperCase()]) {
			const res = await replace(app, c.id, q.id, mcq("Dup", [{ id, text: "A", correct: true }, { id: second, text: "B", correct: false }]), ada.cookie);
			expectJsonError(res, 400, "Each option can appear only once.");
		}
		expect(strictQuestionResponse.parse((await read(app, c.id, q.id, ada.cookie).expect(200)).body).question).toEqual(q);
	});

	it("answers 404 QUESTION_NOT_FOUND for an unknown question and creates nothing", async () => {
		const { app, ada, collection, questions } = await setup();
		const c = await collection(ada);
		expectJsonError(await replace(app, c.id, randomUUID(), mcq("Ghost", opts(2)), ada.cookie), 404, QUESTION_NOT_FOUND);
		expect(questions.all()).toEqual([]);
	});
});

describe("AC4: reorder takes every question id exactly once and returns the list in the new order", () => {
	async function three() {
		const t = await setup();
		const c = await t.collection(t.ada);
		const qs = [];
		for (const p of ["A", "B", "C"]) {
			qs.push(await t.made(t.ada, c.id, mcq(p, opts(2))));
		}
		return { ...t, c, qs };
	}

	it("reorders, returns the new order with contiguous positions, and the list agrees", async () => {
		const { app, ada, c, qs, listed } = await three();
		const res = await reorder(app, c.id, { questionIds: [qs[2].id, qs[0].id, qs[1].id] }, ada.cookie);
		expect(res.status, res.text).toBe(200);
		const out = strictListResponse.parse(res.body).questions;
		expect(out.map((q) => q.prompt)).toEqual(["C", "A", "B"]);
		expect(out.map((q) => q.position)).toEqual([0, 1, 2]);
		expect(await listed(ada, c.id)).toEqual(out);
		// Content is untouched by a reorder.
		expect(out.find((q) => q.id === qs[0].id)?.content).toEqual(qs[0].content);
	});

	it("accepts ids in any letter case", async () => {
		const { app, ada, c, qs, listed } = await three();
		const res = await reorder(app, c.id, { questionIds: [qs[1].id.toUpperCase(), qs[2].id, qs[0].id.toUpperCase()] }, ada.cookie);
		expect(res.status, res.text).toBe(200);
		expect(strictListResponse.parse(res.body).questions.map((q) => q.id)).toEqual([qs[1].id, qs[2].id, qs[0].id]);
		expect((await listed(ada, c.id)).map((q) => q.prompt)).toEqual(["B", "C", "A"]);
	});

	it("accepts the current order unchanged", async () => {
		const { app, ada, c, qs } = await three();
		const res = await reorder(app, c.id, { questionIds: qs.map((q) => q.id) }, ada.cookie).expect(200);
		expect(strictListResponse.parse(res.body).questions.map((q) => q.prompt)).toEqual(["A", "B", "C"]);
	});

	it("accepts an empty list for an empty collection", async () => {
		const { app, ada, collection } = await setup();
		const c = await collection(ada);
		const res = await reorder(app, c.id, { questionIds: [] }, ada.cookie).expect(200);
		expect(strictListResponse.parse(res.body)).toEqual({ questions: [] });
	});

	it("refuses missing, extra, unknown or duplicate ids with 400 or 409 QUESTIONS_CHANGED, and the order stays", async () => {
		const { app, ada, bob, c, qs, collection, made, listed } = await three();
		const before = await listed(ada, c.id);
		const otherOfMine = await made(ada, (await collection(ada, "Other")).id);
		const bobs = await made(bob, (await collection(bob)).id);
		const [a, b, cc] = qs.map((q) => q.id);
		const cases: Array<[string, unknown]> = [
			["one missing", { questionIds: [cc, a] }],
			["empty", { questionIds: [] }],
			["an unknown extra", { questionIds: [cc, a, b, randomUUID()] }],
			["an unknown in place of one", { questionIds: [cc, a, randomUUID()] }],
			["a duplicate in place of one", { questionIds: [cc, a, a] }],
			["a duplicate on top", { questionIds: [cc, a, b, a] }],
			["a duplicate in another letter case", { questionIds: [cc, a, b, a.toUpperCase()] }],
			["another collection's question in place of one", { questionIds: [cc, a, otherOfMine.id] }],
			["another instructor's question in place of one", { questionIds: [cc, a, bobs.id] }],
			["another instructor's question on top", { questionIds: [cc, a, b, bobs.id] }],
			["a malformed id", { questionIds: [cc, a, "not-a-uuid"] }],
			["a number", { questionIds: [cc, a, 7] }],
			["not an array", { questionIds: a }],
			["no questionIds", {}],
			["null", { questionIds: null }],
		];
		for (const [label, body] of cases) {
			const res = await reorder(app, c.id, body, ada.cookie);
			expect({ label, refused: [400, 409].includes(res.status) }).toEqual({ label, refused: true });
			expectJsonError(res, res.status);
			if (res.status === 409) {
				expect(res.body.error).toBe(QUESTIONS_CHANGED);
			}
			if (res.status === 400) {
				const parsed = reorderQuestionsRequestSchema.safeParse(body);
				if (!parsed.success) {
					expect(res.body.error).toBe(parsed.error.issues[0].message);
				}
			}
		}
		expect(await listed(ada, c.id)).toEqual(before);
	});
});

describe("AC5: delete removes the question and the remaining positions close up", () => {
	it("answers 204 with no body, closes the gap, and a second delete is 404 QUESTION_NOT_FOUND", async () => {
		const { app, ada, collection, made, listed } = await setup();
		const c = await collection(ada);
		const qs = [];
		for (const p of ["A", "B", "C", "D"]) {
			qs.push(await made(ada, c.id, mcq(p, opts(2))));
		}

		const res = await remove(app, c.id, qs[1].id, ada.cookie);
		expect(res.status).toBe(204);
		expect(res.text).toBe("");
		const after = await listed(ada, c.id);
		expect(after.map((q) => q.prompt)).toEqual(["A", "C", "D"]);
		expect(after.map((q) => q.position)).toEqual([0, 1, 2]);
		expectJsonError(await read(app, c.id, qs[1].id, ada.cookie), 404, QUESTION_NOT_FOUND);
		expectJsonError(await remove(app, c.id, qs[1].id, ada.cookie), 404, QUESTION_NOT_FOUND);
		expectJsonError(await replace(app, c.id, qs[1].id, mcq("Back", opts(2)), ada.cookie), 404, QUESTION_NOT_FOUND);

		await remove(app, c.id, qs[0].id, ada.cookie).expect(204);
		await remove(app, c.id, qs[3].id, ada.cookie).expect(204);
		expect((await listed(ada, c.id)).map((q) => [q.prompt, q.position])).toEqual([["C", 0]]);

		const next = await made(ada, c.id, mcq("E", opts(2)));
		expect(next.position).toBe(1);
	});

	it("a reorder naming the deleted question is refused afterwards", async () => {
		const { app, ada, collection, made, listed } = await setup();
		const c = await collection(ada);
		const a = await made(ada, c.id);
		const b = await made(ada, c.id);
		await remove(app, c.id, a.id, ada.cookie).expect(204);
		const res = await reorder(app, c.id, { questionIds: [b.id, a.id] }, ada.cookie);
		expect([400, 409]).toContain(res.status);
		expect((await listed(ada, c.id)).map((q) => q.id)).toEqual([b.id]);
	});
});

describe("AC6: a collection holds at most 200 questions", () => {
	it("refuses the 201st with QUESTION_LIMIT_REACHED; deleting one makes room again", async () => {
		const { app, ada, collection, made, listed, questions } = await setup();
		const c = await collection(ada);
		let last: Question | undefined;
		for (let i = 0; i < MAX_QUESTIONS_PER_COLLECTION; i++) {
			last = await made(ada, c.id, mcq(`Q${i}`, opts(2)));
		}
		expect(last?.position).toBe(199);

		const res = await create(app, c.id, mcq("One too many", opts(2)), ada.cookie);
		expectJsonError(res, 409, QUESTION_LIMIT_REACHED);
		expect(questions.all()).toHaveLength(200);
		expect((await listed(ada, c.id)).some((q) => q.prompt === "One too many")).toBe(false);

		await remove(app, c.id, last!.id, ada.cookie).expect(204);
		expect((await made(ada, c.id, mcq("Fits now", opts(2)))).position).toBe(199);
		expectJsonError(await create(app, c.id, mcq("Full again", opts(2)), ada.cookie), 409, QUESTION_LIMIT_REACHED);
	});

	it("the limit is per collection", async () => {
		const { ada, collection, made } = await setup();
		const full = await collection(ada, "Full");
		for (let i = 0; i < MAX_QUESTIONS_PER_COLLECTION; i++) {
			await made(ada, full.id, mcq(`Q${i}`, opts(2)));
		}
		const other = await collection(ada, "Other");
		expect((await made(ada, other.id)).position).toBe(0);
	});
});

// Since F10 (ADR-010) having responses no longer locks a question: only being
// open in a session does.
describe("AC7: a question open in a session cannot be replaced or deleted", () => {
	it.each([
		["open in a session", "openInSession", QUESTION_OPEN_NO_EDIT, QUESTION_OPEN_NO_DELETE],
	] as const)("%s: PUT and DELETE are 409 with the matching message and the question is unchanged", async (_label, mark, editMsg, deleteMsg) => {
		const { app, ada, collection, made, questions } = await setup();
		const c = await collection(ada);
		const q = await made(ada, c.id);
		questions[mark](q.id);
		const before = strictQuestionResponse.parse((await read(app, c.id, q.id, ada.cookie).expect(200)).body).question;

		expectJsonError(await replace(app, c.id, q.id, mcq("Changed", opts(2)), ada.cookie), 409, editMsg);
		expectJsonError(await replace(app, c.id, q.id, mcq(q.prompt, q.content.options), ada.cookie), 409, editMsg);
		expectJsonError(await remove(app, c.id, q.id, ada.cookie), 409, deleteMsg);
		expectJsonError(await remove(app, c.id, q.id, ada.cookie), 409, deleteMsg);

		const after = strictQuestionResponse.parse((await read(app, c.id, q.id, ada.cookie).expect(200)).body).question;
		expect(after).toEqual(before);
	});

	it("an answered question says so (hasResponses) and can still be reordered", async () => {
		const { app, ada, collection, made, listed, questions } = await setup();
		const c = await collection(ada);
		const a = await made(ada, c.id, mcq("A", opts(2)));
		const b = await made(ada, c.id, mcq("B", opts(2)));
		questions.addResponse(a.id);
		expect(strictQuestionResponse.parse((await read(app, c.id, a.id, ada.cookie).expect(200)).body).question.hasResponses).toBe(true);

		const res = await reorder(app, c.id, { questionIds: [b.id, a.id] }, ada.cookie).expect(200);
		const out = strictListResponse.parse(res.body).questions;
		expect(out.map((q) => [q.prompt, q.position, q.hasResponses])).toEqual([
			["B", 0, false],
			["A", 1, true],
		]);
		expect(out[1].content).toEqual(a.content);
		expect((await listed(ada, c.id)).map((q) => q.id)).toEqual([b.id, a.id]);
	});

	it("an invalid body to a locked question is still a 400 (validation first), and nothing changes", async () => {
		const { app, ada, collection, made, questions } = await setup();
		const c = await collection(ada);
		const q = await made(ada, c.id);
		questions.openInSession(q.id);
		expectJsonError(await replace(app, c.id, q.id, mcq("", opts(2)), ada.cookie), 400);
		expect(strictQuestionResponse.parse((await read(app, c.id, q.id, ada.cookie).expect(200)).body).question.prompt).toBe(q.prompt);
	});
});

describe("AC9: instructor A cannot reach instructor B's questions; signed-out requests get 401", () => {
	const directions = [
		["Ada on Bob's", "ada", "bob"],
		["Bob on Ada's", "bob", "ada"],
	] as const;

	it.each(directions)("%s: every route answers exactly the 404 of something that does not exist, and nothing changes", async (_label, actorKey, ownerKey) => {
		const t = await setup();
		const actor = t[actorKey];
		const owner = t[ownerKey];
		const theirs = await t.collection(owner, "Owner's");
		const theirQs = [await t.made(owner, theirs.id, mcq("Owner's secret question", opts(3))), await t.made(owner, theirs.id)];
		const mine = await t.collection(actor, "Actor's");
		const myQ = await t.made(actor, mine.id);
		const before = JSON.stringify(t.questions.all().filter((q) => q.collectionId === theirs.id));
		const unknownC = randomUUID();
		const unknownQ = randomUUID();
		const q = theirQs[0];
		const body = mcq("Hijacked", opts(2));

		const pairs: Array<[string, Response, Response]> = [
			// B's collection, compared with a collection that does not exist.
			["list", await list(t.app, theirs.id, actor.cookie), await list(t.app, unknownC, actor.cookie)],
			["create", await create(t.app, theirs.id, body, actor.cookie), await create(t.app, unknownC, body, actor.cookie)],
			[
				"reorder",
				await reorder(t.app, theirs.id, { questionIds: theirQs.map((x) => x.id).reverse() }, actor.cookie),
				await reorder(t.app, unknownC, { questionIds: theirQs.map((x) => x.id).reverse() }, actor.cookie),
			],
			["read", await read(t.app, theirs.id, q.id, actor.cookie), await read(t.app, unknownC, unknownQ, actor.cookie)],
			["replace", await replace(t.app, theirs.id, q.id, body, actor.cookie), await replace(t.app, unknownC, unknownQ, body, actor.cookie)],
			[
				"replace keeping B's option ids",
				await replace(t.app, theirs.id, q.id, mcq("Hijacked", q.content.options), actor.cookie),
				await replace(t.app, unknownC, unknownQ, mcq("Hijacked", q.content.options), actor.cookie),
			],
			["delete", await remove(t.app, theirs.id, q.id, actor.cookie), await remove(t.app, unknownC, unknownQ, actor.cookie)],
			// B's question through A's own collection, compared with an unknown question there.
			["read via own collection", await read(t.app, mine.id, q.id, actor.cookie), await read(t.app, mine.id, unknownQ, actor.cookie)],
			[
				"replace via own collection",
				await replace(t.app, mine.id, q.id, body, actor.cookie),
				await replace(t.app, mine.id, unknownQ, body, actor.cookie),
			],
			["delete via own collection", await remove(t.app, mine.id, q.id, actor.cookie), await remove(t.app, mine.id, unknownQ, actor.cookie)],
			// A's question through B's collection.
			["read own question via their collection", await read(t.app, theirs.id, myQ.id, actor.cookie), await read(t.app, unknownC, unknownQ, actor.cookie)],
			// Upper-case ids do not slip past.
			[
				"read (upper-case ids)",
				await read(t.app, theirs.id.toUpperCase(), q.id.toUpperCase(), actor.cookie),
				await read(t.app, unknownC.toUpperCase(), unknownQ.toUpperCase(), actor.cookie),
			],
		];
		for (const [name, other, missing] of pairs) {
			expectJsonError(other, 404);
			expect({ name, status: other.status, body: other.body }).toEqual({ name, status: missing.status, body: missing.body });
			expect(other.text, name).toBe(missing.text);
			expect(other.text).not.toContain("secret");
			expect(other.text).not.toContain(owner.id);
		}
		expect(pairs[0][1].body.error).toBe(COLLECTION_NOT_FOUND);
		expect(pairs[3][1].body.error).toBe(QUESTION_NOT_FOUND);

		// A reorder of A's own collection that names B's question is refused, not a way in.
		const smuggle = await reorder(t.app, mine.id, { questionIds: [myQ.id, q.id] }, actor.cookie);
		expect([400, 409]).toContain(smuggle.status);

		expect(JSON.stringify(t.questions.all().filter((x) => x.collectionId === theirs.id))).toBe(before);
		expect((await t.listed(owner, theirs.id)).map((x) => x.id)).toEqual(theirQs.map((x) => x.id));
		expect((await t.listed(actor, mine.id)).map((x) => x.id)).toEqual([myQ.id]);
	});

	it.each(directions)("%s: B's answered or open question is still a 404 to A, never 409", async (_label, actorKey, ownerKey) => {
		const t = await setup();
		const actor = t[actorKey];
		const theirs = await t.collection(t[ownerKey]);
		const answered = await t.made(t[ownerKey], theirs.id);
		const open = await t.made(t[ownerKey], theirs.id);
		t.questions.addResponse(answered.id);
		t.questions.openInSession(open.id);
		const missingPut = await replace(t.app, randomUUID(), randomUUID(), mcq("X", opts(2)), actor.cookie);
		const missingDelete = await remove(t.app, randomUUID(), randomUUID(), actor.cookie);
		for (const q of [answered, open]) {
			const put = await replace(t.app, theirs.id, q.id, mcq("X", opts(2)), actor.cookie);
			const del = await remove(t.app, theirs.id, q.id, actor.cookie);
			expect(put.text).toBe(missingPut.text);
			expect(del.text).toBe(missingDelete.text);
			expectJsonError(put, 404);
			expectJsonError(del, 404);
		}
	});

	it("a full collection of B's is a 404 to A on create, never 409", async () => {
		const t = await setup();
		const theirs = await t.collection(t.bob);
		for (let i = 0; i < MAX_QUESTIONS_PER_COLLECTION; i++) {
			await t.made(t.bob, theirs.id, mcq(`Q${i}`, opts(2)));
		}
		const res = await create(t.app, theirs.id, mcq("X", opts(2)), t.ada.cookie);
		expectJsonError(res, 404, COLLECTION_NOT_FOUND);
	});

	function routes(cid: string, qid: string) {
		return [
			["GET list", (app: Express, cookie?: string) => list(app, cid, cookie)],
			["POST", (app: Express, cookie?: string) => create(app, cid, mcq("Sneaky", opts(2)), cookie)],
			["PUT order", (app: Express, cookie?: string) => reorder(app, cid, { questionIds: [qid] }, cookie)],
			["GET one", (app: Express, cookie?: string) => read(app, cid, qid, cookie)],
			["PUT one", (app: Express, cookie?: string) => replace(app, cid, qid, mcq("Sneaky", opts(2)), cookie)],
			["DELETE one", (app: Express, cookie?: string) => remove(app, cid, qid, cookie)],
		] as const;
	}

	it.each([
		["no cookie", () => undefined],
		["a made-up session", () => `engageed_session=${randomBytes(32).toString("base64url")}`],
		["a malformed session", () => "engageed_session=abc"],
	])("signed out (%s): every route is 401 { error } and changes nothing", async (_label, cookie) => {
		const t = await setup();
		const c = await t.collection(t.ada);
		const q = await t.made(t.ada, c.id, mcq("Ada's question", opts(2)));
		const before = JSON.stringify(t.questions.all());
		for (const [name, call] of routes(c.id, q.id)) {
			const res = await call(t.app, cookie());
			expectJsonError(res, 401);
			expect(res.text, name).not.toContain("Ada's question");
		}
		// Even with an id that does not exist or is malformed: sign-in comes first.
		for (const [, call] of routes("not-a-uuid", "nope")) {
			expectJsonError(await call(t.app, cookie()), 401);
		}
		expect(JSON.stringify(t.questions.all())).toBe(before);
	});

	it("after logout, the old cookie gets 401 on every route", async () => {
		const t = await setup();
		const c = await t.collection(t.ada);
		const q = await t.made(t.ada, c.id);
		await request(t.app).post("/api/auth/logout").set("Cookie", t.ada.cookie).send({}).expect(204);
		for (const [, call] of routes(c.id, q.id)) {
			expectJsonError(await call(t.app, t.ada.cookie), 401);
		}
		expect(t.questions.all()).toHaveLength(1);
	});
});

describe("AC10: validation, Content-Type and malformed ids", () => {
	const two = opts(2);
	const invalid: Array<[string, unknown, string?]> = [
		["one option", mcq("Q", opts(1)), "A multiple-choice question needs at least 2 options."],
		["no options", mcq("Q", []), "A multiple-choice question needs at least 2 options."],
		["eleven options", mcq("Q", opts(11)), "A multiple-choice question can have at most 10 options."],
		["options missing", { type: "io.github.m-messer.engageed.mcq", prompt: "Q", content: {} }, "You must give the options."],
		["options not an array", { type: "io.github.m-messer.engageed.mcq", prompt: "Q", content: { options: "a,b" } }, "You must give the options."],
		["content missing", { type: "io.github.m-messer.engageed.mcq", prompt: "Q" }],
		["prompt missing", { type: "io.github.m-messer.engageed.mcq", content: { options: two } }, "You must enter the question."],
		["empty prompt", mcq("", two), "You must enter the question."],
		["space-only prompt", mcq("   \n\t  ", two), "You must enter the question."],
		["invisible-only prompt", mcq("​​", two), "You must enter the question."],
		["2001-character prompt", mcq("x".repeat(2001), two), "The question must be at most 2000 characters long."],
		["prompt a number", mcq(7 as unknown as string, two), "You must enter the question."],
		["prompt with a NUL", mcq("a\u0000b", two), "The text cannot contain control characters."],
		["prompt with a bidi override", mcq("a‮b", two), "The text cannot contain text-direction control characters."],
		["empty option", mcq("Q", [{ text: "", correct: true }, { text: "B", correct: false }]), "You must enter the option's text."],
		["space-only option", mcq("Q", [{ text: "  ", correct: true }, { text: "B", correct: false }]), "You must enter the option's text."],
		["501-character option", mcq("Q", [{ text: "o".repeat(501), correct: true }, { text: "B", correct: false }]), "An option must be at most 500 characters long."],
		["option without correct", mcq("Q", [{ text: "A" } as Opt, { text: "B", correct: false }]), "You must say whether each option is correct."],
		["correct as a string", mcq("Q", [{ text: "A", correct: "true" as unknown as boolean }, { text: "B", correct: false }]), "You must say whether each option is correct."],
		["option id not a UUID", mcq("Q", [{ id: "abc", text: "A", correct: true }, { text: "B", correct: false }])],
		["type missing", { prompt: "Q", content: { options: two } }, "Unknown question type."],
		["unknown type", { type: "essay", prompt: "Q", content: { options: two } }, "Unknown question type."],
	];

	it.each(invalid)("POST with %s is 400 with the shared message and creates nothing", async (_label, body, literal) => {
		const { app, ada, collection, questions } = await setup();
		const c = await collection(ada);
		const res = await create(app, c.id, body, ada.cookie);
		expectJsonError(res, 400, contractMessage(body));
		if (literal) {
			expect(res.body.error).toBe(literal);
		}
		expect(questions.all()).toEqual([]);
	});

	it.each(invalid)("PUT with %s is 400 with the shared message and changes nothing", async (_label, body, literal) => {
		const { app, ada, collection, made } = await setup();
		const c = await collection(ada);
		const q = await made(ada, c.id);
		const res = await replace(app, c.id, q.id, body, ada.cookie);
		expectJsonError(res, 400, contractMessage(body));
		if (literal) {
			expect(res.body.error).toBe(literal);
		}
		expect(strictQuestionResponse.parse((await read(app, c.id, q.id, ada.cookie).expect(200)).body).question).toEqual(q);
	});

	it.each([
		["an array", "[]"],
		["a string", '"io.github.m-messer.engageed.mcq"'],
		["null", "null"],
		["malformed JSON", '{"type":'],
		["an empty body", ""],
	])("POST, PUT and PUT order with a body that is %s are 400", async (_label, raw) => {
		const { app, ada, collection, made, questions } = await setup();
		const c = await collection(ada);
		const q = await made(ada, c.id);
		const before = JSON.stringify(questions.all());
		for (const req of [request(app).post(base(c.id)), request(app).put(one(c.id, q.id)), request(app).put(`${base(c.id)}/order`)]) {
			expectJsonError(await req.set("Cookie", ada.cookie).set("Content-Type", "application/json").send(raw), 400);
		}
		expect(JSON.stringify(questions.all())).toBe(before);
	});

	it.each([
		["text/plain", "text/plain"],
		["a form", "application/x-www-form-urlencoded"],
		["text/json", "text/json"],
		["no Content-Type", undefined],
	])("POST, PUT, PUT order and DELETE with %s are 415 and change nothing", async (_label, type) => {
		const { app, ada, collection, made, questions } = await setup();
		const c = await collection(ada);
		const q = await made(ada, c.id);
		const before = JSON.stringify(questions.all());
		const payloads = [
			[request(app).post(base(c.id)), JSON.stringify(mcq("Smuggled", opts(2)))],
			[request(app).put(one(c.id, q.id)), JSON.stringify(mcq("Smuggled", opts(2)))],
			[request(app).put(`${base(c.id)}/order`), JSON.stringify({ questionIds: [q.id] })],
			[request(app).delete(one(c.id, q.id)), "{}"],
		] as const;
		for (const [req, raw] of payloads) {
			const sent = req.set("Cookie", ada.cookie);
			const res = type === undefined ? await sent : await sent.set("Content-Type", type).send(raw);
			expectJsonError(res, 415);
		}
		expect(JSON.stringify(questions.all())).toBe(before);
	});

	it("accepts application/json with a charset", async () => {
		const { app, ada, collection } = await setup();
		const c = await collection(ada);
		await request(app)
			.post(base(c.id))
			.set("Cookie", ada.cookie)
			.set("Content-Type", "application/json; charset=utf-8")
			.send(JSON.stringify(mcq("Charset", opts(2))))
			.expect(201);
	});

	const malformed = [
		"abc",
		"1",
		"null",
		"..%2Fx",
		"%2e%2e",
		"a".repeat(2000),
		"zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz",
		"%27%20OR%20%271%27%3D%271",
	];

	it("a malformed question id is a 404 JSON on GET, PUT and DELETE, never a 500", async () => {
		const { app, ada, collection, made, questions } = await setup();
		const c = await collection(ada);
		const q = await made(ada, c.id);
		for (const id of [...malformed, `${q.id}x`, `${q.id}%20`, `${q.id}%00`, q.id.replace(/-/g, ""), "order"]) {
			for (const [method, res] of [
				["GET", await read(app, c.id, id, ada.cookie)],
				// PUT …/order is the reorder route, so "order" is not a question id there.
				...(id === "order" ? [] : ([["PUT", await replace(app, c.id, id, mcq("Changed", opts(2)), ada.cookie)]] as const)),
				["DELETE", await remove(app, c.id, id, ada.cookie)],
			] as const) {
				expect({ id: id.slice(0, 40), method, status: res.status }).toEqual({ id: id.slice(0, 40), method, status: 404 });
				expectJsonError(res, 404);
			}
		}
		expect(questions.all()).toHaveLength(1);
	});

	it("a malformed collection id is a 404 JSON on every route, never a 500", async () => {
		const { app, ada, collection, made, questions } = await setup();
		const c = await collection(ada);
		const q = await made(ada, c.id);
		for (const id of [...malformed, `${c.id}x`, `${c.id}%00`]) {
			for (const [method, res] of [
				["GET list", await list(app, id, ada.cookie)],
				["POST", await create(app, id, mcq("New", opts(2)), ada.cookie)],
				["PUT order", await reorder(app, id, { questionIds: [q.id] }, ada.cookie)],
				["GET one", await read(app, id, q.id, ada.cookie)],
				["PUT one", await replace(app, id, q.id, mcq("Changed", opts(2)), ada.cookie)],
				["DELETE one", await remove(app, id, q.id, ada.cookie)],
			] as const) {
				expect({ id: id.slice(0, 40), method, status: res.status }).toEqual({ id: id.slice(0, 40), method, status: 404 });
				expectJsonError(res, 404);
			}
		}
		expect(questions.all()).toHaveLength(1);
	});
});
