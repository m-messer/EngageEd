import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request, { type Response } from "supertest";
import type { Express } from "express";
import { z } from "zod";
import { collectionSchema, errorResponseSchema } from "@engageed/shared";
import { shortAnswerContentSchema, shortAnswerQuestionInputSchema, shortAnswerQuestionSchema } from "@engageed/plugin-short-answer";
import { QUESTION_NOT_FOUND, QUESTION_TYPE_CHANGED } from "../../../src/routes/questions";
import { signIn, type SignedInInstructor } from "../../support/collections";
import type { CheckerFacade } from "@engageed/checkers";
import { recordedFacade } from "../../support/checkers";
import { createQuestionsTestApp, mathsExpressionInput, mcqInput, shortAnswerInput } from "../../support/questions";

// Acceptance tests for F16 "short answers", slice 2 (shared), criterion 1 on
// the API's side: an instructor authors a "Short answer" question through
// /api/collections/:collectionId/questions with a prompt, 0 to 20 accepted
// answers of 1 to 60 characters that are different once normalised, "Case
// matters", "Ignore accents" and how many groups to show. A question with no
// accepted answers is a poll. Matching is pure, so no checker is involved:
// the app is built without a checker facade and saving must still work.
//
// The ownership checks of the generic question routes run over the real
// plugin registry, but they name no type, so the ones below repeat them for
// this type: another instructor's question is a question that does not exist.
// The live variant (short-answer.live.spec.ts) proves the storage in Postgres.

/** A stored short answer question, strict at every level, so an extra field fails. */
const strictQuestion = shortAnswerQuestionSchema.extend({ content: shortAnswerContentSchema.strict() }).strict();
const strictQuestionResponse = z.object({ question: strictQuestion }).strict();
const strictListResponse = z.object({ questions: z.array(z.unknown()) }).strict();
const strictCollectionResponse = z.object({ collection: collectionSchema.strict() }).strict();

const TYPE = "io.github.m-messer.engageed.short-answer";

const base = (collectionId: string) => `/api/collections/${collectionId}/questions`;
const one = (collectionId: string, questionId: string) => `${base(collectionId)}/${questionId}`;

const create = (app: Express, cid: string, body: unknown, cookie: string) =>
	request(app).post(base(cid)).set("Cookie", cookie).send(body as object);
const read = (app: Express, cid: string, qid: string, cookie: string) => request(app).get(one(cid, qid)).set("Cookie", cookie);
const replace = (app: Express, cid: string, qid: string, body: unknown, cookie: string) =>
	request(app).put(one(cid, qid)).set("Cookie", cookie).send(body as object);
const remove = (app: Express, cid: string, qid: string, cookie: string) =>
	request(app).delete(one(cid, qid)).set("Cookie", cookie).set("Content-Type", "application/json").send({});

function expectJsonError(res: Response, status: number, message?: string) {
	expect(res.status, `body ${res.text}`).toBe(status);
	expect(res.type).toBe("application/json");
	expect(errorResponseSchema.strict().safeParse(res.body).success, `body ${res.text}`).toBe(true);
	if (message !== undefined) {
		expect(res.body.error).toBe(message);
	}
}

/** Status, type and body of a response, for proving two 404s are the same. */
const snapshot = (res: Response) => ({ status: res.status, type: res.type, body: res.text });

/** The first message the shared contract gives for a body: what the API must answer with. */
function contractMessage(body: unknown): string {
	const parsed = shortAnswerQuestionInputSchema.safeParse(body);
	expect(parsed.success, "the case is invalid by the contract").toBe(false);
	return parsed.error?.issues[0]?.message ?? "";
}

/** A short answer request body with `content` in place of its content. */
const withContent = (content: object) => ({ type: TYPE, prompt: "Name the capital of France.", content });

/**
 * The app without a checker facade, as a short answer question needs none. A test that also saves a maths
 * expression question, whose accepted answers a checker reads, passes a facade.
 */
async function setup(checkers?: CheckerFacade) {
	const test = createQuestionsTestApp({ checkers });
	const ada = await signIn(test.app, test.oidc, "Ada");
	const bob = await signIn(test.app, test.oidc, "Bob");
	const collection = async (who: SignedInInstructor, title = "Geography") =>
		strictCollectionResponse.parse(
			(await request(test.app).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201)).body,
		).collection;
	const made = async (who: SignedInInstructor, cid: string, body: unknown = shortAnswerInput()) => {
		const res = await create(test.app, cid, body, who.cookie);
		expect(res.status, res.text).toBe(201);
		return strictQuestionResponse.parse(res.body).question;
	};
	const madeOther = async (who: SignedInInstructor, cid: string, body: object) => {
		const res = await create(test.app, cid, body, who.cookie);
		expect(res.status, res.text).toBe(201);
		return res.body.question as { id: string };
	};
	const listed = async (who: SignedInInstructor, cid: string) =>
		strictListResponse.parse((await request(test.app).get(base(cid)).set("Cookie", who.cookie).expect(200)).body).questions;
	return { ...test, ada, bob, collection, made, madeOther, listed };
}

describe("an instructor creates a short answer question", () => {
	it("answers 201 with the question as stored, with both options off and 10 groups when they are left out", async () => {
		const { app, ada, collection } = await setup();
		const c = await collection(ada);

		const res = await create(
			app,
			c.id,
			shortAnswerInput("What is the capital of France?", ["Paris", "Lutetia"], { explanation: "On the Seine.", revealOnClose: true }),
			ada.cookie,
		);

		expect(res.status, res.text).toBe(201);
		const { question } = strictQuestionResponse.parse(res.body);
		expect(question).toMatchObject({
			collectionId: c.id,
			type: TYPE,
			position: 0,
			prompt: "What is the capital of France?",
			content: { acceptedAnswers: ["Paris", "Lutetia"], caseSensitive: false, ignoreAccents: false, maxGroups: 10 },
			explanation: "On the Seine.",
			revealOnClose: true,
			hasResponses: false,
			inUse: false,
		});
	});

	it("stores the options sent", async () => {
		const { ada, collection, made } = await setup();
		const c = await collection(ada);

		const question = await made(
			ada,
			c.id,
			shortAnswerInput("Q", ["résumé"], { content: { caseSensitive: true, ignoreAccents: true, maxGroups: 3 } }),
		);

		expect(question.content).toEqual({ acceptedAnswers: ["résumé"], caseSensitive: true, ignoreAccents: true, maxGroups: 3 });
	});

	it("keeps the accepted answers in the order and spelling the instructor typed, trimmed", async () => {
		const { ada, collection, made } = await setup();
		const c = await collection(ada);

		const question = await made(ada, c.id, shortAnswerInput("Q", ["  Lutetia ", "paris", "Le Chatelier"]));

		expect(question.content.acceptedAnswers).toEqual(["Lutetia", "paris", "Le Chatelier"]);
	});

	it("takes no accepted answers, as a poll", async () => {
		const { ada, collection, made } = await setup();
		const c = await collection(ada);

		const question = await made(ada, c.id, shortAnswerInput("One word for today's lecture.", []));

		expect(question.content.acceptedAnswers).toEqual([]);
	});

	it("takes 20 accepted answers of 60 characters, the most", async () => {
		const { ada, collection, made } = await setup();
		const c = await collection(ada);
		const answers = Array.from({ length: 20 }, (_, index) => `${String(index).padStart(2, "0")}${"x".repeat(58)}`);

		const question = await made(ada, c.id, shortAnswerInput("Q", answers));

		expect(question.content.acceptedAnswers).toEqual(answers);
	});

	it("needs no checker: the API is built without a checker facade and still saves it", async () => {
		const { app, ada, collection } = await setup();
		const c = await collection(ada);

		const res = await create(app, c.id, shortAnswerInput(), ada.cookie);

		expect(res.status, res.text).toBe(201);
	});

	it("reads the question back, and lists it with the collection's other questions in position order", async () => {
		const { app, ada, collection, made, madeOther, listed } = await setup();
		const c = await collection(ada);
		const mcq = await madeOther(ada, c.id, mcqInput("Which is a vector?", 2));
		const short = await made(ada, c.id, shortAnswerInput("Capital?", ["Paris"], { content: { maxGroups: 4 } }));

		const res = await read(app, c.id, short.id, ada.cookie);

		expect(res.status, res.text).toBe(200);
		expect(strictQuestionResponse.parse(res.body).question).toEqual(short);
		const all = (await listed(ada, c.id)) as { id: string; type: string }[];
		expect(all.map(({ id, type }) => ({ id, type }))).toEqual([
			{ id: mcq.id, type: "io.github.m-messer.engageed.mcq" },
			{ id: short.id, type: TYPE },
		]);
		expect(strictQuestion.parse(all[1])).toEqual(short);
	});
});

describe("the content an instructor sends is checked against the contract", () => {
	const twentyOne = Array.from({ length: 21 }, (_, index) => `answer ${index}`);
	const cases: [string, unknown][] = [
		["no accepted answers field", withContent({})],
		["accepted answers that are not a list", withContent({ acceptedAnswers: "Paris" })],
		["an empty accepted answer", withContent({ acceptedAnswers: ["Paris", ""] })],
		["a blank accepted answer", withContent({ acceptedAnswers: ["   "] })],
		["an accepted answer of 61 characters", withContent({ acceptedAnswers: ["x".repeat(61)] })],
		["an accepted answer that is not text", withContent({ acceptedAnswers: [42] })],
		["an accepted answer with a control character", withContent({ acceptedAnswers: ["Par\u0007is"] })],
		["an accepted answer with nothing to match", withContent({ acceptedAnswers: ["?!."] })],
		["21 accepted answers", withContent({ acceptedAnswers: twentyOne })],
		["two accepted answers that match once normalised", withContent({ acceptedAnswers: ["Paris", " paris. "] })],
		["two accepted answers that match once accents are ignored", withContent({ acceptedAnswers: ["résumé", "resume"], ignoreAccents: true })],
		["a caseSensitive that is not a boolean", withContent({ acceptedAnswers: ["Paris"], caseSensitive: "yes" })],
		["an ignoreAccents that is not a boolean", withContent({ acceptedAnswers: ["Paris"], ignoreAccents: 1 })],
		["maxGroups 0", withContent({ acceptedAnswers: ["Paris"], maxGroups: 0 })],
		["maxGroups 51", withContent({ acceptedAnswers: ["Paris"], maxGroups: 51 })],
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

	it("names the second of two matching accepted answers", async () => {
		const { app, ada, collection } = await setup();
		const c = await collection(ada);

		const res = await create(app, c.id, withContent({ acceptedAnswers: ["Paris", "PARIS."] }), ada.cookie);

		expectJsonError(res, 400);
		expect(res.body.error).toContain("PARIS.");
	});

	it("takes two accepted answers that differ only by case when case matters", async () => {
		const { ada, collection, made } = await setup();
		const c = await collection(ada);

		const question = await made(ada, c.id, shortAnswerInput("Q", ["Paris", "paris"], { content: { caseSensitive: true } }));

		expect(question.content.acceptedAnswers).toEqual(["Paris", "paris"]);
	});
});

describe("a short answer question is replaced whole, and keeps its type", () => {
	it("replaces the prompt, the accepted answers and the options, keeping the id and position", async () => {
		const { app, ada, collection, made } = await setup();
		const c = await collection(ada);
		const question = await made(ada, c.id, shortAnswerInput("Capital?", ["Paris"], { content: { maxGroups: 3 } }));

		const res = await replace(
			app,
			c.id,
			question.id,
			shortAnswerInput("Capital of Spain?", ["Madrid", "Mad"], { content: { caseSensitive: true, maxGroups: 12 }, explanation: "On the Manzanares." }),
			ada.cookie,
		);

		expect(res.status, res.text).toBe(200);
		const replaced = strictQuestionResponse.parse(res.body).question;
		expect(replaced).toMatchObject({
			id: question.id,
			position: question.position,
			type: TYPE,
			prompt: "Capital of Spain?",
			content: { acceptedAnswers: ["Madrid", "Mad"], caseSensitive: true, ignoreAccents: false, maxGroups: 12 },
			explanation: "On the Manzanares.",
		});
		expect(strictQuestionResponse.parse((await read(app, c.id, question.id, ada.cookie)).body).question).toEqual(replaced);
	});

	it("goes back to each option's default when a replace leaves it out, not to the stored value", async () => {
		const { app, ada, collection, made } = await setup();
		const c = await collection(ada);
		const question = await made(
			ada,
			c.id,
			shortAnswerInput("Q", ["Paris"], { content: { caseSensitive: true, ignoreAccents: true, maxGroups: 3 } }),
		);

		const res = await replace(app, c.id, question.id, shortAnswerInput("Q", ["Paris"]), ada.cookie);

		expect(res.status, res.text).toBe(200);
		expect(strictQuestionResponse.parse(res.body).question.content).toEqual({
			acceptedAnswers: ["Paris"],
			caseSensitive: false,
			ignoreAccents: false,
			maxGroups: 10,
		});
	});

	it("refuses to turn a short answer question into another type, or another type into short answer, with 400", async () => {
		const { app, ada, collection, made, madeOther } = await setup(recordedFacade().facade);
		const c = await collection(ada);
		const short = await made(ada, c.id);
		const maths = await madeOther(ada, c.id, mathsExpressionInput("Simplify", ["2x+2"]));
		const mcq = await madeOther(ada, c.id, mcqInput("Which?", 2));

		const toMaths = await replace(app, c.id, short.id, mathsExpressionInput("Simplify", ["2x+2"]), ada.cookie);
		const toMcq = await replace(app, c.id, short.id, mcqInput("Which?", 2), ada.cookie);
		const fromMaths = await replace(app, c.id, maths.id, shortAnswerInput(), ada.cookie);
		const fromMcq = await replace(app, c.id, mcq.id, shortAnswerInput(), ada.cookie);

		for (const res of [toMaths, toMcq, fromMaths, fromMcq]) {
			expectJsonError(res, 400, QUESTION_TYPE_CHANGED);
		}
		expect(strictQuestionResponse.parse((await read(app, c.id, short.id, ada.cookie)).body).question).toEqual(short);
	});
});

describe("an instructor deletes a short answer question", () => {
	it("answers 204 and the question is gone from the collection", async () => {
		const { app, ada, collection, made, listed } = await setup();
		const c = await collection(ada);
		const question = await made(ada, c.id);

		const res = await remove(app, c.id, question.id, ada.cookie);

		expect(res.status, res.text).toBe(204);
		expect(await listed(ada, c.id)).toEqual([]);
		expectJsonError(await read(app, c.id, question.id, ada.cookie), 404, QUESTION_NOT_FOUND);
	});
});

describe("ownership: another instructor's short answer question is a question that does not exist", () => {
	it("gives Bob the same 404 for reading, replacing and deleting Ada's question as for an unknown one, and changes nothing", async () => {
		const { app, ada, bob, collection, made } = await setup();
		const c = await collection(ada);
		const question = await made(ada, c.id, shortAnswerInput("Capital?", ["Paris"], { content: { maxGroups: 4 } }));
		const unknown = randomUUID();
		const body = shortAnswerInput("Stolen", ["y"]);

		const reads = [await read(app, c.id, question.id, bob.cookie), await read(app, c.id, unknown, bob.cookie)];
		const replaces = [await replace(app, c.id, question.id, body, bob.cookie), await replace(app, c.id, unknown, body, bob.cookie)];
		const deletes = [await remove(app, c.id, question.id, bob.cookie), await remove(app, c.id, unknown, bob.cookie)];

		for (const [theirs, missing] of [reads, replaces, deletes]) {
			expectJsonError(theirs, 404, QUESTION_NOT_FOUND);
			expect(snapshot(theirs)).toEqual(snapshot(missing));
		}
		expect(strictQuestionResponse.parse((await read(app, c.id, question.id, ada.cookie)).body).question).toEqual(question);
	});

	it("does not let Bob create a short answer question in Ada's collection", async () => {
		const { app, ada, bob, collection, listed } = await setup();
		const c = await collection(ada);

		const theirs = await create(app, c.id, shortAnswerInput(), bob.cookie);
		const missing = await create(app, randomUUID(), shortAnswerInput(), bob.cookie);

		expect(theirs.status).toBe(404);
		expect(snapshot(theirs)).toEqual(snapshot(missing));
		expect(await listed(ada, c.id)).toEqual([]);
	});

	it("refuses a signed-out request to create a short answer question with 401", async () => {
		const { app, ada, collection, listed } = await setup();
		const c = await collection(ada);

		const res = await request(app).post(base(c.id)).send(shortAnswerInput());

		expectJsonError(res, 401);
		expect(await listed(ada, c.id)).toEqual([]);
	});
});
