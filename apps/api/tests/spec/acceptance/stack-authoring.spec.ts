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
import { stackContentSchema, stackQuestionInputSchema, stackQuestionSchema } from "@engageed/plugin-stack";
import { QUESTION_NOT_FOUND, QUESTION_TYPE_CHANGED } from "../../../src/routes/questions";
import { recordedFacade, type RecordedFacade, switchableFacade } from "../../support/checkers";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { createQuestionsTestApp, mathsExpressionInput, mcqInput, stackInput } from "../../support/questions";

// Acceptance tests for F12 "maths input", slice 10 (stack-api), on the API's
// side: an instructor authors a "STACK question" through
// /api/collections/:collectionId/questions, with a prompt, a teacher answer
// as LaTeX, one of the four answer tests (AlgEquiv, EqualComAss, FacForm,
// Expanded) and how many answer groups to show (1 to 50, default 10). On
// create and replace the API has the STACK checker read the teacher answer
// through its checker facade (ADR-013, "Authoring"): a teacher answer the
// checker cannot read is refused with 400 and nothing is saved, and a
// checker that is unavailable or times out answers 503. A teacher answer
// that is not itself in the form FacForm or Expanded asks for is still a
// good one, since it is the student who must write that form.
//
// The app is the real one over the in-memory stores in tests/support, with
// the real checker facade over the fake checkers (tests/support/checkers.ts)
// given to the questions router as `checkers`. The live variant
// (stack.live.spec.ts) proves the storage in Postgres.

/** A stored STACK question, strict at every level, so an extra field fails. */
const strictQuestion = stackQuestionSchema.extend({ content: stackContentSchema.strict() }).strict();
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

/** The first message the shared contract gives for a STACK body: what the API must answer with. */
function contractMessage(body: unknown): string {
	const parsed = stackQuestionInputSchema.safeParse(body);
	expect(parsed.success, "the case is invalid by the contract").toBe(false);
	return parsed.error?.issues[0]?.message ?? "";
}

/** A STACK request body with `content` in place of its content. */
const withContent = (content: object) => ({ type: "io.github.m-messer.engageed.stack", prompt: "Factorise x^2-1.", content });

async function setup(checkers: RecordedFacade = recordedFacade()) {
	const test = createQuestionsTestApp({ checkers: checkers.facade });
	const ada = await signIn(test.app, test.oidc, "Ada");
	const bob = await signIn(test.app, test.oidc, "Bob");
	const collection = async (who: SignedInInstructor, title = "Algebra") =>
		strictCollectionResponse.parse(
			(await request(test.app).post("/api/collections").set("Cookie", who.cookie).send({ title }).expect(201)).body,
		).collection;
	const made = async (who: SignedInInstructor, cid: string, body: unknown = stackInput()) => {
		const res = await create(test.app, cid, body, who.cookie);
		expect(res.status, res.text).toBe(201);
		return strictQuestionResponse.parse(res.body).question;
	};
	/** Creates a question of another type, read with the contract's own response schema rather than the STACK-only one. */
	const madeOther = async (who: SignedInInstructor, cid: string, body: { type: string }) => {
		const res = await create(test.app, cid, body, who.cookie);
		expect(res.status, res.text).toBe(201);
		const { question } = questionResponseSchema.parse(res.body);
		expect(question.type).toBe(body.type);
		return question;
	};
	const listed = async (who: SignedInInstructor, cid: string) =>
		strictListResponse.parse((await request(test.app).get(base(cid)).set("Cookie", who.cookie).expect(200)).body).questions;
	return { ...test, ada, bob, collection, made, madeOther, listed, checkers };
}

describe("an instructor creates a STACK question", () => {
	it("answers 201 with the question as stored, with 10 answer groups when maxGroups is left out", async () => {
		const { app, ada, collection } = await setup();
		const c = await collection(ada);

		const res = await create(
			app,
			c.id,
			stackInput("Factorise $x^2-1$.", "(x-1)(x+1)", "FacForm", {
				explanation: "A difference of two squares.",
				revealOnClose: true,
			}),
			ada.cookie,
		);

		expect(res.status, res.text).toBe(201);
		const { question } = strictQuestionResponse.parse(res.body);
		expect(question).toMatchObject({
			collectionId: c.id,
			type: "io.github.m-messer.engageed.stack",
			position: 0,
			prompt: "Factorise $x^2-1$.",
			content: { teacherAnswer: "(x-1)(x+1)", answerTest: "FacForm", maxGroups: 10 },
			explanation: "A difference of two squares.",
			revealOnClose: true,
			hasResponses: false,
			inUse: false,
		});
	});

	it.each(["AlgEquiv", "EqualComAss", "FacForm", "Expanded"])("stores the answer test %s", async (answerTest) => {
		const { ada, collection, made } = await setup();
		const c = await collection(ada);

		const question = await made(ada, c.id, stackInput("Q", "x^2+2x+1", answerTest));

		expect(question.content.answerTest).toBe(answerTest);
	});

	it("stores the maxGroups sent, from 1 to 50, and the teacher answer trimmed", async () => {
		const { ada, collection, made } = await setup();
		const c = await collection(ada);

		const fewest = await made(ada, c.id, stackInput("A", " x+1 ", "AlgEquiv", { content: { maxGroups: 1 } }));
		const most = await made(ada, c.id, stackInput("B", "x", "AlgEquiv", { content: { maxGroups: 50 } }));

		expect(fewest.content).toEqual({ teacherAnswer: "x+1", answerTest: "AlgEquiv", maxGroups: 1 });
		expect(most.content.maxGroups).toBe(50);
	});

	it("takes capital letters as variables in the teacher answer", async () => {
		const { ada, collection, made } = await setup();
		const c = await collection(ada);

		const question = await made(ada, c.id, stackInput("Factorise", "(A-B)(A+B)", "FacForm"));

		expect(question.content.teacherAnswer).toBe("(A-B)(A+B)");
	});

	it("reads the question back, and lists it with the collection's other questions in position order", async () => {
		const { app, ada, collection, made, madeOther, listed } = await setup();
		const c = await collection(ada);
		const mcq = await madeOther(ada, c.id, mcqInput("Which is a vector?", 2));
		const maths = await madeOther(ada, c.id, mathsExpressionInput("Simplify", ["2x+2"]));
		const stack = await made(ada, c.id, stackInput("Factorise", "(x-1)(x+1)", "FacForm", { content: { maxGroups: 4 } }));

		const res = await read(app, c.id, stack.id, ada.cookie);

		expect(res.status, res.text).toBe(200);
		expect(strictQuestionResponse.parse(res.body).question).toEqual(stack);
		const all = (await listed(ada, c.id)) as { id: string; type: string }[];
		expect(all.map(({ id, type }) => ({ id, type }))).toEqual([
			{ id: mcq.id, type: "io.github.m-messer.engageed.mcq" },
			{ id: maths.id, type: "io.github.m-messer.engageed.maths-expression" },
			{ id: stack.id, type: "io.github.m-messer.engageed.stack" },
		]);
		expect(strictQuestion.parse(all[2])).toEqual(stack);
	});
});

describe("the content an instructor sends is checked against the contract", () => {
	const cases: [string, unknown][] = [
		["no teacher answer", withContent({ answerTest: "AlgEquiv" })],
		["a blank teacher answer", withContent({ teacherAnswer: "   ", answerTest: "AlgEquiv" })],
		["a teacher answer of 501 characters", withContent({ teacherAnswer: "x".repeat(501), answerTest: "AlgEquiv" })],
		["a teacher answer with a control character", withContent({ teacherAnswer: "x\u0007+1", answerTest: "AlgEquiv" })],
		["a teacher answer with a text-direction character", withContent({ teacherAnswer: "x‮+1", answerTest: "AlgEquiv" })],
		["a teacher answer that is not a string", withContent({ teacherAnswer: 42, answerTest: "AlgEquiv" })],
		["a list of teacher answers", withContent({ teacherAnswer: ["x", "y"], answerTest: "AlgEquiv" })],
		["no answer test", withContent({ teacherAnswer: "x" })],
		["an answer test STACK has but EngageEd does not offer", withContent({ teacherAnswer: "x", answerTest: "NumRelative" })],
		["an answer test in the wrong case", withContent({ teacherAnswer: "x", answerTest: "algequiv" })],
		["accepted answers instead of a teacher answer", withContent({ acceptedAnswers: ["x"], answerTest: "AlgEquiv" })],
		["maxGroups 0", withContent({ teacherAnswer: "x", answerTest: "AlgEquiv", maxGroups: 0 })],
		["maxGroups 51", withContent({ teacherAnswer: "x", answerTest: "AlgEquiv", maxGroups: 51 })],
		["a maxGroups that is not whole", withContent({ teacherAnswer: "x", answerTest: "AlgEquiv", maxGroups: 2.5 })],
		["a maxGroups that is a string", withContent({ teacherAnswer: "x", answerTest: "AlgEquiv", maxGroups: "10" })],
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

	it("accepts 500 characters, the most a teacher answer may have", async () => {
		const { ada, collection, made } = await setup();
		const c = await collection(ada);

		const question = await made(ada, c.id, stackInput("Long", "x".repeat(500), "AlgEquiv"));

		expect(question.content.teacherAnswer).toHaveLength(500);
	});
});

describe("a STACK question is replaced whole, and keeps its type", () => {
	it("replaces the prompt, the teacher answer, the answer test and maxGroups, keeping the id and position", async () => {
		const { app, ada, collection, made } = await setup();
		const c = await collection(ada);
		const question = await made(ada, c.id, stackInput("Factorise", "(x-1)(x+1)", "FacForm", { content: { maxGroups: 3 } }));

		const res = await replace(
			app,
			c.id,
			question.id,
			stackInput("Expand", "x^2+2x+1", "Expanded", { content: { maxGroups: 12 }, explanation: "FOIL" }),
			ada.cookie,
		);

		expect(res.status, res.text).toBe(200);
		const replaced = strictQuestionResponse.parse(res.body).question;
		expect(replaced).toMatchObject({
			id: question.id,
			position: question.position,
			type: "io.github.m-messer.engageed.stack",
			prompt: "Expand",
			content: { teacherAnswer: "x^2+2x+1", answerTest: "Expanded", maxGroups: 12 },
			explanation: "FOIL",
		});
		expect(strictQuestionResponse.parse((await read(app, c.id, question.id, ada.cookie)).body).question).toEqual(replaced);
	});

	it("goes back to 10 answer groups when a replace leaves maxGroups out", async () => {
		const { app, ada, collection, made } = await setup();
		const c = await collection(ada);
		const question = await made(ada, c.id, stackInput("Factorise", "(x-1)(x+1)", "FacForm", { content: { maxGroups: 3 } }));

		const res = await replace(app, c.id, question.id, stackInput("Factorise", "(x-1)(x+1)", "FacForm"), ada.cookie);

		expect(res.status, res.text).toBe(200);
		expect(strictQuestionResponse.parse(res.body).question.content.maxGroups).toBe(10);
	});

	it("refuses to turn a STACK question into another type, or another type into STACK, with 400", async () => {
		const { app, ada, collection, made, madeOther } = await setup();
		const c = await collection(ada);
		const stack = await made(ada, c.id);
		const maths = await madeOther(ada, c.id, mathsExpressionInput("Simplify", ["2x+2"]));
		const mcq = await madeOther(ada, c.id, mcqInput("Which?", 2));

		const toMaths = await replace(app, c.id, stack.id, mathsExpressionInput("Simplify", ["2x+2"]), ada.cookie);
		const toMcq = await replace(app, c.id, stack.id, mcqInput("Which?", 2), ada.cookie);
		const fromMaths = await replace(app, c.id, maths.id, stackInput(), ada.cookie);
		const fromMcq = await replace(app, c.id, mcq.id, stackInput(), ada.cookie);

		for (const res of [toMaths, toMcq, fromMaths, fromMcq]) {
			expectJsonError(res, 400, QUESTION_TYPE_CHANGED);
		}
		expect(strictQuestionResponse.parse((await read(app, c.id, stack.id, ada.cookie)).body).question).toEqual(stack);
	});
});

describe("the teacher answer is checked on save through the checker facade (ADR-013)", () => {
	it("has the STACK checker read the teacher answer against itself when a question is created, and no other checker", async () => {
		const { ada, collection, made, checkers } = await setup();
		const c = await collection(ada);

		await made(ada, c.id, stackInput("Factorise", "(x-1)(x+1)", "FacForm"));

		expect([...new Set(checkers.selfChecked())]).toEqual(["(x-1)(x+1)"]);
		expect(checkers.stackCalls.check.length + checkers.stackCalls.equivalent.length).toBeGreaterThan(0);
		expect(checkers.calls.check.length + checkers.calls.equivalent.length).toBe(0);
	});

	it("has the STACK checker read the replacement's teacher answer when a question is replaced", async () => {
		const { app, ada, collection, made, checkers } = await setup();
		const c = await collection(ada);
		const question = await made(ada, c.id, stackInput("Factorise", "(x-1)(x+1)", "FacForm"));
		const before = checkers.selfChecked().length;

		const res = await replace(app, c.id, question.id, stackInput("Expand", "x^2+2x+1", "Expanded"), ada.cookie);

		expect(res.status, res.text).toBe(200);
		expect([...new Set(checkers.selfChecked().slice(before))]).toEqual(["x^2+2x+1"]);
	});

	it.each([
		["FacForm", "x^{2}-1"],
		["Expanded", "(x+1)^2"],
	])(
		"saves a %s question whose teacher answer %s is not itself in that form, since the student is the one who must write it so",
		async (answerTest, teacherAnswer) => {
			const checkers = recordedFacade({ notInForm: [teacherAnswer] });
			const { ada, collection, made } = await setup(checkers);
			const c = await collection(ada);

			const question = await made(ada, c.id, stackInput("Q", teacherAnswer, answerTest));

			expect(question.content).toMatchObject({ teacherAnswer, answerTest });
		},
	);

	it("refuses with 400 a teacher answer the checker cannot read, naming the teacher answer, and saves nothing", async () => {
		const checkers = recordedFacade({ unreadable: ["\\frac{x}{"] });
		const { app, ada, collection, listed } = await setup(checkers);
		const c = await collection(ada);

		const res = await create(app, c.id, stackInput("Factorise", "\\frac{x}{", "AlgEquiv"), ada.cookie);

		expectJsonError(res, 400, /teacher answer/i);
		expect(await listed(ada, c.id)).toEqual([]);
	});

	it("refuses a replacement whose teacher answer the checker cannot read, leaving the question as it was", async () => {
		const checkers = recordedFacade({ unreadable: ["\\sqrt{"] });
		const { app, ada, collection, made } = await setup(checkers);
		const c = await collection(ada);
		const question = await made(ada, c.id, stackInput("Factorise", "(x-1)(x+1)", "FacForm"));

		const res = await replace(app, c.id, question.id, stackInput("Changed", "\\sqrt{", "AlgEquiv"), ada.cookie);

		expectJsonError(res, 400, /teacher answer/i);
		expect(strictQuestionResponse.parse((await read(app, c.id, question.id, ada.cookie)).body).question).toEqual(question);
	});

	it("answers 503 when the checker is unavailable, and saves nothing", async () => {
		const { app, ada, collection, listed } = await setup(recordedFacade({ behaviour: { mode: "fail" } }));
		const c = await collection(ada);

		const res = await create(app, c.id, stackInput(), ada.cookie);

		expectJsonError(res, 503);
		expect(await listed(ada, c.id)).toEqual([]);
	});

	it("answers 503 when the checker does not answer in time, and saves nothing", async () => {
		const { app, ada, collection, listed } = await setup(recordedFacade({ behaviour: { mode: "hang" }, timeoutMs: 50 }));
		const c = await collection(ada);

		const res = await create(app, c.id, stackInput(), ada.cookie);

		expectJsonError(res, 503);
		expect(await listed(ada, c.id)).toEqual([]);
	});

	it("answers 503 to a replacement while the checker is unavailable, leaving the question as it was", async () => {
		const checker = switchableFacade(recordedFacade());
		const test = createQuestionsTestApp({ checkers: checker.facade });
		const ada = await signIn(test.app, test.oidc, "Ada");
		const c = strictCollectionResponse.parse(
			(await request(test.app).post("/api/collections").set("Cookie", ada.cookie).send({ title: "Algebra" }).expect(201)).body,
		).collection;
		const created = await create(test.app, c.id, stackInput(), ada.cookie);
		expect(created.status, created.text).toBe(201);
		const question = strictQuestionResponse.parse(created.body).question;
		checker.use(recordedFacade({ behaviour: { mode: "fail" } }));

		const res = await replace(test.app, c.id, question.id, stackInput("Changed", "x", "AlgEquiv"), ada.cookie);

		expectJsonError(res, 503);
		expect(strictQuestionResponse.parse((await read(test.app, c.id, question.id, ada.cookie)).body).question).toEqual(question);
	});

	it("answers 503 when the API was given no checker facade, and saves nothing", async () => {
		const test = createQuestionsTestApp();
		const ada = await signIn(test.app, test.oidc, "Ada");
		const c = strictCollectionResponse.parse(
			(await request(test.app).post("/api/collections").set("Cookie", ada.cookie).send({ title: "Algebra" }).expect(201)).body,
		).collection;

		const res = await create(test.app, c.id, stackInput(), ada.cookie);

		expectJsonError(res, 503);
		expect(test.questions.all()).toEqual([]);
	});

	it("does not call the checker for a body the contract refuses", async () => {
		const { app, ada, collection, checkers } = await setup();
		const c = await collection(ada);

		await create(app, c.id, withContent({ teacherAnswer: "x", answerTest: "NumRelative" }), ada.cookie).expect(400);

		expect(checkers.callCount()).toBe(0);
	});
});

describe("ownership: another instructor's STACK question is a question that does not exist", () => {
	it("gives Bob the same 404 for reading, replacing and deleting Ada's question as for an unknown one, and changes nothing", async () => {
		const { app, ada, bob, collection, made } = await setup();
		const c = await collection(ada);
		const question = await made(ada, c.id, stackInput("Factorise", "(x-1)(x+1)", "FacForm", { content: { maxGroups: 4 } }));
		const unknown = randomUUID();
		const body = stackInput("Stolen", "y", "AlgEquiv");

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

	it("does not let Bob create a STACK question in Ada's collection", async () => {
		const { app, ada, bob, collection, listed } = await setup();
		const c = await collection(ada);

		const theirs = await create(app, c.id, stackInput(), bob.cookie);
		const missing = await create(app, randomUUID(), stackInput(), bob.cookie);

		expect(theirs.status).toBe(404);
		expect(snapshot(theirs)).toEqual(snapshot(missing));
		expect(await listed(ada, c.id)).toEqual([]);
	});

	it("refuses a signed-out request to create a STACK question with 401, calling no checker", async () => {
		const { app, ada, collection, checkers, listed } = await setup();
		const c = await collection(ada);

		const res = await request(app).post(base(c.id)).send(stackInput());

		expectJsonError(res, 401);
		expect(checkers.callCount()).toBe(0);
		expect(await listed(ada, c.id)).toEqual([]);
	});
});
