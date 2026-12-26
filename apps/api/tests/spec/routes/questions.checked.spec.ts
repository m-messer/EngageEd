import { describe, expect, it } from "vitest";
import request from "supertest";
import { MAX_QUESTIONS_PER_COLLECTION, type QuestionInputEnvelope as QuestionInput } from "@engageed/shared";
import {
	QUESTION_LIMIT_REACHED,
	QUESTION_NOT_FOUND,
	QUESTION_OPEN_NO_EDIT,
	QUESTION_TYPE_CHANGED,
} from "../../../src/routes/questions";
import { COLLECTION_NOT_FOUND } from "../../../src/routes/collections";
import { recordedFacade } from "../../support/checkers";
import { signIn } from "../../support/collections";
import { createQuestionsTestApp, mathsExpressionInput, mcqInput } from "../../support/questions";

// A save of a checked type has its accepted answers read by the checker only
// once the instructor's own question, its type and its lock allow the save,
// so a save refused for any of those makes no checker call (ADR-013,
// "Authoring"): another instructor cannot drive computer algebra calls, and
// the refusal is the one a save of any type gets.

async function setup() {
	const checkers = recordedFacade();
	const test = createQuestionsTestApp({ checkers: checkers.facade });
	const ada = await signIn(test.app, test.oidc, "Ada");
	const bob = await signIn(test.app, test.oidc, "Bob");
	const adas = await test.collections.create(ada.id, { title: "Ada's" });
	return { ...test, checkers, ada, bob, adas };
}

const base = (collectionId: string) => `/api/collections/${collectionId}/questions`;

/** A maths expression question as the store takes it. */
const storedMaths: QuestionInput = { type: "io.github.m-messer.engageed.maths-expression", prompt: "Simplify 2(x+1).", content: { acceptedAnswers: ["2x+2"] } };

describe("a save of a checked type that is refused before the checker", () => {
	it("gives Bob a 404 for creating in Ada's collection, with no checker call", async () => {
		const { app, checkers, bob, adas } = await setup();

		const res = await request(app).post(base(adas.id)).set("Cookie", bob.cookie).send(mathsExpressionInput());

		expect(res.status, res.text).toBe(404);
		expect(res.body).toEqual({ error: COLLECTION_NOT_FOUND });
		expect(checkers.callCount()).toBe(0);
	});

	it("gives Bob a 404 for replacing Ada's question, with no checker call", async () => {
		const { app, checkers, questions, ada, bob, adas } = await setup();
		const question = await questions.create(ada.id, adas.id, storedMaths);

		const res = await request(app).put(`${base(adas.id)}/${question.id}`).set("Cookie", bob.cookie).send(mathsExpressionInput("Stolen", ["y"]));

		expect(res.status, res.text).toBe(404);
		expect(res.body).toEqual({ error: QUESTION_NOT_FOUND });
		expect(checkers.callCount()).toBe(0);
	});

	it("refuses a replace of a question open in a session with 409, with no checker call", async () => {
		const { app, checkers, questions, ada, adas } = await setup();
		const question = await questions.create(ada.id, adas.id, storedMaths);
		questions.openInSession(question.id);

		const res = await request(app).put(`${base(adas.id)}/${question.id}`).set("Cookie", ada.cookie).send(mathsExpressionInput("New", ["y"]));

		expect(res.status, res.text).toBe(409);
		expect(res.body).toEqual({ error: QUESTION_OPEN_NO_EDIT });
		expect(checkers.callCount()).toBe(0);
	});

	it("refuses turning multiple choice into a checked type with 400, with no checker call", async () => {
		const { app, checkers, questions, ada, adas } = await setup();
		const question = await questions.create(ada.id, adas.id, mcqInput());

		const res = await request(app).put(`${base(adas.id)}/${question.id}`).set("Cookie", ada.cookie).send(mathsExpressionInput());

		expect(res.status, res.text).toBe(400);
		expect(res.body).toEqual({ error: QUESTION_TYPE_CHANGED });
		expect(checkers.callCount()).toBe(0);
	});

	it("refuses a create in a full collection with 409, with no checker call", async () => {
		const { app, checkers, questions, ada, adas } = await setup();
		for (let count = 0; count < MAX_QUESTIONS_PER_COLLECTION; count++) {
			await questions.create(ada.id, adas.id, mcqInput(`Question ${count}`));
		}

		const res = await request(app).post(base(adas.id)).set("Cookie", ada.cookie).send(mathsExpressionInput());

		expect(res.status, res.text).toBe(409);
		expect(res.body).toEqual({ error: QUESTION_LIMIT_REACHED });
		expect(checkers.callCount()).toBe(0);
	});

	it("still checks the accepted answers of a save that is allowed", async () => {
		const { app, checkers, questions, ada, adas } = await setup();
		const question = await questions.create(ada.id, adas.id, storedMaths);

		const res = await request(app).put(`${base(adas.id)}/${question.id}`).set("Cookie", ada.cookie).send(mathsExpressionInput("New", ["y"]));

		expect(res.status, res.text).toBe(200);
		expect(checkers.selfChecked()).toEqual(["y"]);
	});
});
