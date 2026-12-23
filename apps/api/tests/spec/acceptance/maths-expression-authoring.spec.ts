import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request, { type Response } from "supertest";
import type { Express } from "express";
import { z } from "zod";
import {
	collectionSchema,
	errorResponseSchema,
	questionResponseSchema,
} from "@engageed/shared";
import { mathsExpressionContentSchema, mathsExpressionQuestionInputSchema, mathsExpressionQuestionSchema } from "@engageed/plugin-maths-expression";
import { QUESTION_NOT_FOUND, QUESTION_TYPE_CHANGED } from "../../../src/routes/questions";
import { recordedFacade, type RecordedFacade, switchableFacade } from "../../support/checkers";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { createQuestionsTestApp, mathsExpressionInput, mcqInput } from "../../support/questions";

// Acceptance tests for F12 "maths input", slice 6 (maths-expression-api),
// criterion 1 on the API's side: an instructor authors a "Maths expression"
// question through /api/collections/:collectionId/questions, with a prompt,
// one to five accepted answers as LaTeX and how many answer groups to show
// (1 to 50, default 10). On create and replace the API checks each accepted
// answer against itself through its checker facade (ADR-013, "Authoring"): an
// answer the checker cannot read is refused with 400 and nothing is saved,
// and a checker that is unavailable or times out answers 503. Multiple choice
// never calls a checker.
//
// The app is the real one over the in-memory stores in tests/support, with
// the real checker facade over the fake checker (tests/support/checkers.ts)
// given to the questions router as `checkers`. The live variant
// (maths-expression.live.spec.ts) proves the storage in Postgres.

/** A stored maths expression question, strict at every level, so an extra field fails. */
const strictQuestion = mathsExpressionQuestionSchema.extend({ content: mathsExpressionContentSchema.strict() }).strict();
const strictQuestionResponse = z.object({ question: strictQuestion }).strict();
const strictListResponse = z.object({ questions: z.array(z.unknown()) }).strict();
const strictCollectionResponse = z.object({ collection: collectionSchema.strict() }).strict();

const base = (collectionId: string) => `/api/collections/${collectionId}/questions`;
const one = (collectionId: string, questionId: string) => `${base(collectionId)}/${questionId}`;

const create = (app: Express, cid: string, body: unknown, cookie: string) =>
	request(app).post(base(cid)).set("Cookie", cookie).send(body as object);
const read = (app: Express, cid: string, qid: string, cookie: string) => request(app).get(one(cid, qid)).set("Cookie", cookie);
const replace = (app: Express, cid: string, qid: string, body: unknown, cookie: string) =>
	request(app).put(one(cid, qid)).set("Cookie", cookie).send(body as object);
const remove = (app: Express, cid: string, qid: string, cookie: string) =>
	request(app).delete(one(cid, qid)).set("Cookie", cookie).set("Content-Type", "application/json").send({});

function expectJsonError(res: Response, status: number, message?: string | RegExp) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(res.text).not.toMatch(/<html|<!doctype|<pre>|at .*\.ts:/i);
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
	if (typeof message === "string") {
		expect(res.body.error).toBe(message);
	} else if (message !== undefined) {
		expect(res.body.error).toMatch(message);
	}
}

/** Status, type and body of a response, for proving two 404s are the same. */
const snapshot = (res: Response) => ({ status: res.status, type: res.type, body: res.text });

/** The first message the shared contract gives for a maths expression body: what the API must answer with. */
function contractMessage(body: unknown): string {
	const parsed = mathsExpressionQuestionInputSchema.safeParse(body);
	expect(parsed.success, "the case is invalid by the contract").toBe(false);
	return parsed.error?.issues[0]?.message ?? "";
}

/** The same request body with `acceptedAnswers` (and any other content) in place of its content. */
const withContent = (content: object) => ({ type: "io.github.m-messer.engageed.maths-expression", prompt: "Simplify 2(x+1).", content });

async function setup(checkers: RecordedFacade = recordedFacade()) {
	const test = createQuestionsTestApp({ checkers: checkers.facade });
	const ada = await signIn(test.app, test.oidc, "Ada");
	const bob = await signIn(test.app, test.oidc, "Bob");
	const collection = async (who: SignedInInstructor, title = "Calculus") =>
		strictCollectionResponse.parse(
			(await request(test.app).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201)).body,
		).collection;
	const made = async (who: SignedInInstructor, cid: string, body: unknown = mathsExpressionInput()) => {
		const res = await create(test.app, cid, body, who.cookie);
		expect(res.status, res.text).toBe(201);
		return strictQuestionResponse.parse(res.body).question;
	};
	/** Creates a multiple-choice question, read with the contract's own response schema rather than the maths-only one. */
	const madeMcq = async (who: SignedInInstructor, cid: string, body: unknown) => {
		const res = await create(test.app, cid, body, who.cookie);
		expect(res.status, res.text).toBe(201);
		const { question } = questionResponseSchema.parse(res.body);
		expect(question.type).toBe("io.github.m-messer.engageed.mcq");
		return question;
	};
	const listed = async (who: SignedInInstructor, cid: string) =>
		strictListResponse.parse((await request(test.app).get(base(cid)).set("Cookie", who.cookie).expect(200)).body).questions;
	return { ...test, ada, bob, collection, made, madeMcq, listed, checkers };
}

describe("criterion 1: an instructor creates a maths expression question", () => {
	it("answers 201 with the question as stored, with 10 answer groups when maxGroups is left out", async () => {
		const { app, ada, collection } = await setup();
		const c = await collection(ada);

		const res = await create(
			app,
			c.id,
			mathsExpressionInput("Simplify $2(x+1)$.", ["2x+2", "2\\left(x+1\\right)"], {
				explanation: "Expand the bracket.",
				revealOnClose: true,
			}),
			ada.cookie,
		);

		expect(res.status, res.text).toBe(201);
		const { question } = strictQuestionResponse.parse(res.body);
		expect(question).toMatchObject({
			collectionId: c.id,
			type: "io.github.m-messer.engageed.maths-expression",
			position: 0,
			prompt: "Simplify $2(x+1)$.",
			content: { acceptedAnswers: ["2x+2", "2\\left(x+1\\right)"], maxGroups: 10 },
			explanation: "Expand the bracket.",
			revealOnClose: true,
			hasResponses: false,
			inUse: false,
		});
	});

	it("stores the maxGroups sent, from 1 to 50", async () => {
		const { ada, collection, made } = await setup();
		const c = await collection(ada);

		const fewest = await made(ada, c.id, mathsExpressionInput("A", ["x"], { content: { maxGroups: 1 } }));
		const most = await made(ada, c.id, mathsExpressionInput("B", ["x"], { content: { maxGroups: 50 } }));

		expect(fewest.content.maxGroups).toBe(1);
		expect(most.content.maxGroups).toBe(50);
	});

	it("takes one to five accepted answers, trimmed", async () => {
		const { ada, collection, made } = await setup();
		const c = await collection(ada);

		const single = await made(ada, c.id, mathsExpressionInput("A", [" x+1 "]));
		const five = await made(ada, c.id, mathsExpressionInput("B", ["a", "b", "c", "d", "e"]));

		expect(single.content.acceptedAnswers).toEqual(["x+1"]);
		expect(five.content.acceptedAnswers).toEqual(["a", "b", "c", "d", "e"]);
	});

	it("reads the question back, and lists it with the collection's other questions in position order", async () => {
		const { app, ada, collection, made, madeMcq, listed } = await setup();
		const c = await collection(ada);
		const mcq = await madeMcq(ada, c.id, mcqInput("Which is a vector?", 2));
		const maths = await made(ada, c.id, mathsExpressionInput("Simplify", ["2x+2"], { content: { maxGroups: 4 } }));

		const res = await read(app, c.id, maths.id, ada.cookie);

		expect(res.status, res.text).toBe(200);
		expect(strictQuestionResponse.parse(res.body).question).toEqual(maths);
		const all = (await listed(ada, c.id)) as { id: string; type: string }[];
		expect(all.map(({ id, type }) => ({ id, type }))).toEqual([
			{ id: mcq.id, type: "io.github.m-messer.engageed.mcq" },
			{ id: maths.id, type: "io.github.m-messer.engageed.maths-expression" },
		]);
		expect(strictQuestion.parse(all[1])).toEqual(maths);
	});
});

describe("criterion 1: the content an instructor sends is checked against the contract", () => {
	const cases: [string, unknown][] = [
		["no accepted answer", withContent({ acceptedAnswers: [] })],
		["six accepted answers", withContent({ acceptedAnswers: ["a", "b", "c", "d", "e", "f"] })],
		["the same accepted answer twice, once with spaces round it", withContent({ acceptedAnswers: ["x+1", " x+1 "] })],
		["a blank accepted answer", withContent({ acceptedAnswers: ["x", "   "] })],
		["an accepted answer of 501 characters", withContent({ acceptedAnswers: ["x".repeat(501)] })],
		["an accepted answer with a control character", withContent({ acceptedAnswers: ["x\u0007+1"] })],
		["an accepted answer with a text-direction character", withContent({ acceptedAnswers: ["x‮+1"] })],
		["an accepted answer that is not a string", withContent({ acceptedAnswers: [42] })],
		["no accepted answers at all", withContent({})],
		["maxGroups 0", withContent({ acceptedAnswers: ["x"], maxGroups: 0 })],
		["maxGroups 51", withContent({ acceptedAnswers: ["x"], maxGroups: 51 })],
		["a maxGroups that is not whole", withContent({ acceptedAnswers: ["x"], maxGroups: 2.5 })],
		["a maxGroups that is a string", withContent({ acceptedAnswers: ["x"], maxGroups: "10" })],
	];

	it.each(cases)("refuses %s on create with 400 and the contract's message, saving nothing", async (_name, body) => {
		const { app, ada, collection, listed } = await setup();
		const c = await collection(ada);

		const res = await create(app, c.id, body, ada.cookie);

		expectJsonError(res, 400, contractMessage(body));
		expect(await listed(ada, c.id)).toEqual([]);
	});

	it.each(cases)("refuses %s on replace with 400, leaving the question as it was", async (_name, body) => {
		const { app, ada, collection, made } = await setup();
		const c = await collection(ada);
		const question = await made(ada, c.id);

		const res = await replace(app, c.id, question.id, body, ada.cookie);

		expectJsonError(res, 400, contractMessage(body));
		expect(strictQuestionResponse.parse((await read(app, c.id, question.id, ada.cookie)).body).question).toEqual(question);
	});

	it("accepts 500 characters, the most an accepted answer may have", async () => {
		const { ada, collection, made } = await setup();
		const c = await collection(ada);

		const question = await made(ada, c.id, mathsExpressionInput("Long", ["x".repeat(500)]));

		expect(question.content.acceptedAnswers[0]).toHaveLength(500);
	});
});

describe("criterion 1: a maths expression question is replaced whole, and keeps its type", () => {
	it("replaces the prompt, the accepted answers and maxGroups, keeping the id and position", async () => {
		const { app, ada, collection, made } = await setup();
		const c = await collection(ada);
		const question = await made(ada, c.id, mathsExpressionInput("Simplify", ["2x+2"], { content: { maxGroups: 3 } }));

		const res = await replace(
			app,
			c.id,
			question.id,
			mathsExpressionInput("Expand", ["x^2+2x+1", "1+2x+x^2"], { content: { maxGroups: 12 }, explanation: "FOIL" }),
			ada.cookie,
		);

		expect(res.status, res.text).toBe(200);
		const replaced = strictQuestionResponse.parse(res.body).question;
		expect(replaced).toMatchObject({
			id: question.id,
			position: question.position,
			type: "io.github.m-messer.engageed.maths-expression",
			prompt: "Expand",
			content: { acceptedAnswers: ["x^2+2x+1", "1+2x+x^2"], maxGroups: 12 },
			explanation: "FOIL",
		});
		expect(strictQuestionResponse.parse((await read(app, c.id, question.id, ada.cookie)).body).question).toEqual(replaced);
	});

	it("goes back to 10 answer groups when a replace leaves maxGroups out", async () => {
		const { app, ada, collection, made } = await setup();
		const c = await collection(ada);
		const question = await made(ada, c.id, mathsExpressionInput("Simplify", ["2x+2"], { content: { maxGroups: 3 } }));

		const res = await replace(app, c.id, question.id, mathsExpressionInput("Simplify", ["2x+2"]), ada.cookie);

		expect(res.status, res.text).toBe(200);
		expect(strictQuestionResponse.parse(res.body).question.content.maxGroups).toBe(10);
	});

	it("refuses to turn a maths expression question into multiple choice, or multiple choice into maths, with 400", async () => {
		const { app, ada, collection, made, madeMcq } = await setup();
		const c = await collection(ada);
		const maths = await made(ada, c.id);
		const mcq = await madeMcq(ada, c.id, mcqInput("Which?", 2));

		const toMcq = await replace(app, c.id, maths.id, mcqInput("Which?", 2), ada.cookie);
		const toMaths = await replace(app, c.id, mcq.id, mathsExpressionInput(), ada.cookie);

		expectJsonError(toMcq, 400, QUESTION_TYPE_CHANGED);
		expectJsonError(toMaths, 400, QUESTION_TYPE_CHANGED);
		expect(strictQuestionResponse.parse((await read(app, c.id, maths.id, ada.cookie)).body).question).toEqual(maths);
	});
});

describe("criterion 1: each accepted answer is checked on save through the checker facade (ADR-013)", () => {
	it("checks every accepted answer against itself when a question is created", async () => {
		const { ada, collection, made, checkers } = await setup();
		const c = await collection(ada);

		await made(ada, c.id, mathsExpressionInput("Simplify", ["2x+2", "2(x+1)", "x+x+2"]));

		expect([...new Set(checkers.selfChecked())].sort()).toEqual(["2(x+1)", "2x+2", "x+x+2"].sort());
	});

	it("checks every accepted answer of the replacement when a question is replaced", async () => {
		const { app, ada, collection, made, checkers } = await setup();
		const c = await collection(ada);
		const question = await made(ada, c.id, mathsExpressionInput("Simplify", ["2x+2"]));
		const before = checkers.selfChecked().length;

		const res = await replace(app, c.id, question.id, mathsExpressionInput("Simplify", ["4x", "2x+2x"]), ada.cookie);

		expect(res.status, res.text).toBe(200);
		expect([...new Set(checkers.selfChecked().slice(before))].sort()).toEqual(["2x+2x", "4x"]);
	});

	it("refuses with 400 an accepted answer the checker cannot read, naming it by its number, and saves nothing", async () => {
		const checkers = recordedFacade({ unreadable: ["\\frac{x}{"] });
		const { app, ada, collection, listed } = await setup(checkers);
		const c = await collection(ada);

		const res = await create(app, c.id, mathsExpressionInput("Simplify", ["2x+2", "\\frac{x}{"]), ada.cookie);

		expectJsonError(res, 400, /accepted answer 2\b/i);
		expect(await listed(ada, c.id)).toEqual([]);
	});

	it("names the first accepted answer when that is the one the checker cannot read", async () => {
		const checkers = recordedFacade({ unreadable: ["\\sqrt{"] });
		const { app, ada, collection } = await setup(checkers);
		const c = await collection(ada);

		const res = await create(app, c.id, mathsExpressionInput("Simplify", ["\\sqrt{", "2x+2"]), ada.cookie);

		expectJsonError(res, 400, /accepted answer 1\b/i);
	});

	it("refuses a replacement with an accepted answer the checker cannot read, leaving the question as it was", async () => {
		const checkers = recordedFacade({ unreadable: ["\\frac{x}{"] });
		const { app, ada, collection, made } = await setup(checkers);
		const c = await collection(ada);
		const question = await made(ada, c.id, mathsExpressionInput("Simplify", ["2x+2"]));

		const res = await replace(app, c.id, question.id, mathsExpressionInput("Changed", ["x", "y", "\\frac{x}{"]), ada.cookie);

		expectJsonError(res, 400, /accepted answer 3\b/i);
		expect(strictQuestionResponse.parse((await read(app, c.id, question.id, ada.cookie)).body).question).toEqual(question);
	});

	it("answers 503 when the checker is unavailable, and saves nothing", async () => {
		const { app, ada, collection, listed } = await setup(recordedFacade({ behaviour: { mode: "fail" } }));
		const c = await collection(ada);

		const res = await create(app, c.id, mathsExpressionInput(), ada.cookie);

		expectJsonError(res, 503);
		expect(await listed(ada, c.id)).toEqual([]);
	});

	it("answers 503 when the checker does not answer in time, and saves nothing", async () => {
		const { app, ada, collection, listed } = await setup(recordedFacade({ behaviour: { mode: "hang" }, timeoutMs: 50 }));
		const c = await collection(ada);

		const res = await create(app, c.id, mathsExpressionInput(), ada.cookie);

		expectJsonError(res, 503);
		expect(await listed(ada, c.id)).toEqual([]);
	});

	it("answers 503 to a replacement while the checker is unavailable, leaving the question as it was", async () => {
		const checker = switchableFacade(recordedFacade());
		const test = createQuestionsTestApp({ checkers: checker.facade });
		const ada = await signIn(test.app, test.oidc, "Ada");
		const c = strictCollectionResponse.parse(
			(await request(test.app).post("/api/collections").set("Cookie", ada.cookie).send({ title: "Calculus" }).expect(201)).body,
		).collection;
		const created = await create(test.app, c.id, mathsExpressionInput(), ada.cookie);
		expect(created.status, created.text).toBe(201);
		const question = strictQuestionResponse.parse(created.body).question;
		checker.use(recordedFacade({ behaviour: { mode: "fail" } }));

		const res = await replace(test.app, c.id, question.id, mathsExpressionInput("Changed", ["x"]), ada.cookie);

		expectJsonError(res, 503);
		expect(strictQuestionResponse.parse((await read(test.app, c.id, question.id, ada.cookie)).body).question).toEqual(question);
	});

	it("never calls a checker for a multiple-choice question, on create or on replace", async () => {
		const { app, ada, collection, madeMcq, checkers } = await setup(recordedFacade({ behaviour: { mode: "fail" } }));
		const c = await collection(ada);

		const mcq = await madeMcq(ada, c.id, mcqInput("Which?", 3));
		const res = await replace(app, c.id, mcq.id, { ...mcqInput("Which now?", 2) }, ada.cookie);

		expect(res.status, res.text).toBe(200);
		expect(checkers.callCount()).toBe(0);
	});

	it("does not call the checker for a body the contract refuses", async () => {
		const { app, ada, collection, checkers } = await setup();
		const c = await collection(ada);

		await create(app, c.id, withContent({ acceptedAnswers: ["x", "x"] }), ada.cookie).expect(400);

		expect(checkers.callCount()).toBe(0);
	});
});

describe("ownership: another instructor's maths expression question is a question that does not exist", () => {
	it("gives Bob the same 404 for reading, replacing and deleting Ada's question as for an unknown one, and changes nothing", async () => {
		const { app, ada, bob, collection, made } = await setup();
		const c = await collection(ada);
		const question = await made(ada, c.id, mathsExpressionInput("Simplify", ["2x+2"], { content: { maxGroups: 4 } }));
		const unknown = randomUUID();
		const body = mathsExpressionInput("Stolen", ["y"]);

		const reads = [await read(app, c.id, question.id, bob.cookie), await read(app, c.id, unknown, bob.cookie)];
		const replaces = [
			await replace(app, c.id, question.id, body, bob.cookie),
			await replace(app, c.id, unknown, body, bob.cookie),
		];
		const deletes = [await remove(app, c.id, question.id, bob.cookie), await remove(app, c.id, unknown, bob.cookie)];

		for (const [theirs, missing] of [reads, replaces, deletes]) {
			expectJsonError(theirs, 404, QUESTION_NOT_FOUND);
			expect(snapshot(theirs)).toEqual(snapshot(missing));
		}
		expect(strictQuestionResponse.parse((await read(app, c.id, question.id, ada.cookie)).body).question).toEqual(question);
	});

	it("does not let Bob create a maths expression question in Ada's collection", async () => {
		const { app, ada, bob, collection, listed } = await setup();
		const c = await collection(ada);

		const theirs = await create(app, c.id, mathsExpressionInput(), bob.cookie);
		const missing = await create(app, randomUUID(), mathsExpressionInput(), bob.cookie);

		expect(theirs.status).toBe(404);
		expect(snapshot(theirs)).toEqual(snapshot(missing));
		expect(await listed(ada, c.id)).toEqual([]);
	});
});
