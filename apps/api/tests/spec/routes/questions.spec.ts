import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import {
	MAX_QUESTIONS_PER_COLLECTION,
	questionListResponseSchema,
	questionResponseSchema,
	type QuestionEnvelope as Question,
} from "@engageed/shared";
import { COLLECTION_NOT_FOUND } from "../../../src/routes/collections";
import {
	QUESTION_LIMIT_REACHED,
	QUESTION_NOT_FOUND,
	QUESTION_OPEN_NO_DELETE,
	QUESTION_OPEN_NO_EDIT,
	QUESTION_TYPE_CHANGED,
	QUESTIONS_CHANGED,
} from "../../../src/routes/questions";
import { mcqContentSchema } from "@engageed/plugin-mcq";
import { MCQ_UNKNOWN_OPTION } from "@engageed/plugin-mcq/server";
import { DependencyUnavailableError } from "../../../src/services/errors";
import { QuestionTypeChangeError, type QuestionStore } from "../../../src/services/questions";
import { signIn, type SignedInInstructor } from "../../support/collections";
import { createQuestion, createQuestionsTestApp, mcqInput, unusedQuestions } from "../../support/questions";

/** A clock that only moves when the test says so. */
function manualClock(start = Date.parse("2026-11-17T09:00:00.000Z")) {
	let current = start;
	return { now: () => current, advance: (ms: number) => (current += ms) };
}

async function setup(options: Parameters<typeof createQuestionsTestApp>[0] = {}) {
	const test = createQuestionsTestApp(options);
	const ada = await signIn(test.app, test.oidc, "Ada");
	const bob = await signIn(test.app, test.oidc, "Bob");
	const adas = await test.collections.create(ada.id, { title: "Ada's" });
	const bobs = await test.collections.create(bob.id, { title: "Bob's" });
	return { ...test, ada, bob, adas, bobs };
}

const base = (collectionId: string) => `/api/collections/${collectionId}/questions`;
const json = { "Content-Type": "application/json" };

function options(question: Question) {
	if (question.type !== "io.github.m-messer.engageed.mcq") {
		throw new Error("expected an mcq");
	}
	return mcqContentSchema.parse(question.content).options;
}

describe("POST /api/collections/:collectionId/questions", () => {
	it("appends a question with server ids and answers 201 with the shared shape", async () => {
		const { app, ada, adas } = await setup();

		const res = await request(app)
			.post(base(adas.id))
			.set("Cookie", ada.cookie)
			.send({ type: "io.github.m-messer.engageed.mcq", prompt: "  Which?\r\nPick one.  ", content: { options: [{ text: "A", correct: true }, { text: "B", correct: false }] } })
			.expect(201);

		const { question } = questionResponseSchema.parse(res.body);
		expect(question).toMatchObject({ collectionId: adas.id, type: "io.github.m-messer.engageed.mcq", position: 0, prompt: "Which?\nPick one.", hasResponses: false });
		expect(Object.keys(res.body.question).sort()).toEqual(
			[
				"collectionId",
				"content",
				"createdAt",
				"explanation",
				"hasResponses",
				"id",
				"inUse",
				"position",
				"prompt",
				"revealOnClose",
				"type",
				"updatedAt",
			].sort(),
		);
		expect(options(question).map(({ text, correct }) => ({ text, correct }))).toEqual([
			{ text: "A", correct: true },
			{ text: "B", correct: false },
		]);
		expect(res.headers["cache-control"]).toBe("no-store");

		const second = await createQuestion(app, ada, adas.id);
		expect(second.position).toBe(1);
	});

	it("stores the explanation and revealOnClose, and \"\" and false when the body leaves them out", async () => {
		const { app, ada, adas } = await setup();

		const explained = await createQuestion(app, ada, adas.id, {
			...mcqInput("Explained"),
			explanation: "  Because.  ",
			revealOnClose: true,
		});
		const plain = await createQuestion(app, ada, adas.id, mcqInput("Plain"));

		expect(explained).toMatchObject({ explanation: "Because.", revealOnClose: true });
		expect(plain).toMatchObject({ explanation: "", revealOnClose: false });
		const res = await request(app).get(base(adas.id)).set("Cookie", ada.cookie).expect(200);
		const listed = questionListResponseSchema.parse(res.body).questions;
		expect(listed.map(({ explanation, revealOnClose }) => ({ explanation, revealOnClose }))).toEqual([
			{ explanation: "Because.", revealOnClose: true },
			{ explanation: "", revealOnClose: false },
		]);
	});

	it("ignores an option id and every server field sent in the body", async () => {
		const { app, ada, adas, bobs } = await setup();
		const sentId = randomUUID();

		const res = await request(app)
			.post(base(adas.id))
			.set("Cookie", ada.cookie)
			.send({
				...mcqInput(),
				id: randomUUID(),
				collectionId: bobs.id,
				position: 7,
				hasResponses: true,
				createdAt: "2000-01-01T00:00:00.000Z",
				updatedAt: "2000-01-01T00:00:00.000Z",
				content: { options: [{ id: sentId, text: "A", correct: true, extra: 1 }, { text: "B", correct: false }] },
			})
			.expect(201);

		const { question } = questionResponseSchema.parse(res.body);
		expect(question.collectionId).toBe(adas.id);
		expect(question.position).toBe(0);
		expect(question.hasResponses).toBe(false);
		expect(question.createdAt).not.toBe("2000-01-01T00:00:00.000Z");
		expect(options(question).map(({ id }) => id)).not.toContain(sentId);
		expect(res.body.question.content.options[0]).not.toHaveProperty("extra");
	});

	it("accepts 2 and 10 options, none correct and all correct", async () => {
		const { app, ada, adas } = await setup();
		for (const count of [2, 10]) {
			await request(app).post(base(adas.id)).set("Cookie", ada.cookie).send(mcqInput("Q", count)).expect(201);
		}
		for (const correct of [false, true]) {
			const res = await request(app)
				.post(base(adas.id))
				.set("Cookie", ada.cookie)
				.send({ type: "io.github.m-messer.engageed.mcq", prompt: "Poll", content: { options: [{ text: "A", correct }, { text: "B", correct }] } })
				.expect(201);
			expect(options(questionResponseSchema.parse(res.body).question).every((option) => option.correct === correct)).toBe(true);
		}
	});

	it.each([
		["1 option", mcqInput("Q", 1), "A multiple-choice question needs at least 2 options."],
		["11 options", mcqInput("Q", 11), "A multiple-choice question can have at most 10 options."],
		["an unknown type", { type: "essay", prompt: "Q", content: {} }, "Unknown question type."],
		["no type", { prompt: "Q", content: { options: [] } }, "Unknown question type."],
		["an empty prompt", { ...mcqInput(), prompt: "   " }, "You must enter the question."],
		["an empty option", { type: "io.github.m-messer.engageed.mcq", prompt: "Q", content: { options: [{ text: " ", correct: true }, { text: "B", correct: false }] } }, "You must enter the option's text."],
		["an option without correct", { type: "io.github.m-messer.engageed.mcq", prompt: "Q", content: { options: [{ text: "A" }, { text: "B", correct: false }] } }, "You must say whether each option is correct."],
	])("answers 400 with the first message for %s", async (_name, body, message) => {
		const { app, ada, adas, questions } = await setup();

		const res = await request(app).post(base(adas.id)).set("Cookie", ada.cookie).send(body).expect(400);

		expect(res.body).toEqual({ error: message });
		expect(questions.all()).toEqual([]);
	});

	it("answers 400 for a body that is not an object", async () => {
		const { app, ada, adas } = await setup();
		const res = await request(app).post(base(adas.id)).set("Cookie", ada.cookie).set(json).send("[]").expect(400);
		expect(res.body).toEqual({ error: "The request body must be a JSON object." });
	});

	it("answers 404 for another instructor's, an unknown or a malformed collection, creating nothing", async () => {
		const { app, ada, bobs, questions } = await setup();

		for (const collectionId of [bobs.id, randomUUID(), "nope"]) {
			const res = await request(app).post(base(collectionId)).set("Cookie", ada.cookie).send(mcqInput()).expect(404);
			expect(res.body).toEqual({ error: COLLECTION_NOT_FOUND });
		}
		expect(questions.all()).toEqual([]);
	});

	it("answers 409 at the cap", async () => {
		const { app, ada, adas, questions } = await setup();
		for (let index = 0; index < MAX_QUESTIONS_PER_COLLECTION; index++) {
			await questions.create(ada.id, adas.id, mcqInput());
		}

		const res = await request(app).post(base(adas.id)).set("Cookie", ada.cookie).send(mcqInput()).expect(409);

		expect(res.body).toEqual({ error: QUESTION_LIMIT_REACHED });
		expect(QUESTION_LIMIT_REACHED).toBe("A collection can have at most 200 questions.");
	});
});

describe("GET /api/collections/:collectionId/questions", () => {
	it("lists in position order, and an empty collection as []", async () => {
		const { app, ada, adas } = await setup();
		const empty = await request(app).get(base(adas.id)).set("Cookie", ada.cookie).expect(200);
		expect(empty.body).toEqual({ questions: [] });

		const a = await createQuestion(app, ada, adas.id, mcqInput("A"));
		const b = await createQuestion(app, ada, adas.id, mcqInput("B"));
		const res = await request(app).get(base(adas.id)).set("Cookie", ada.cookie).expect(200);
		expect(questionListResponseSchema.parse(res.body).questions).toEqual([a, b]);
	});

	it("answers 404 for another instructor's or an unknown collection", async () => {
		const { app, ada, bob, bobs } = await setup();
		await createQuestion(app, bob, bobs.id);
		for (const collectionId of [bobs.id, randomUUID(), "nope"]) {
			const res = await request(app).get(base(collectionId)).set("Cookie", ada.cookie).expect(404);
			expect(res.body).toEqual({ error: COLLECTION_NOT_FOUND });
		}
	});

	it("reports hasResponses", async () => {
		const { app, ada, adas, questions } = await setup();
		const a = await createQuestion(app, ada, adas.id);
		questions.addResponse(a.id);
		const res = await request(app).get(base(adas.id)).set("Cookie", ada.cookie).expect(200);
		expect(res.body.questions[0].hasResponses).toBe(true);
	});
});

describe("the question routes across owners", () => {
	async function crossOwnerSetup() {
		const test = await setup();
		const adasOther = await test.collections.create(test.ada.id, { title: "Ada's other" });
		const adaQuestion = await createQuestion(test.app, test.ada, test.adas.id);
		const bobQuestion = await createQuestion(test.app, test.bob, test.bobs.id);
		const paths = [
			`${base(test.bobs.id)}/${bobQuestion.id}`,
			`${base(test.adas.id)}/${bobQuestion.id}`,
			`${base(adasOther.id)}/${adaQuestion.id}`,
			`${base(test.adas.id)}/not-a-uuid`,
			`${base("not-a-uuid")}/${adaQuestion.id}`,
		];
		return { ...test, paths, unknown: `${base(test.adas.id)}/${randomUUID()}` };
	}

	it.each([
		["GET", (app: Parameters<typeof request>[0], who: SignedInInstructor, path: string) => request(app).get(path).set("Cookie", who.cookie)],
		["PUT", (app: Parameters<typeof request>[0], who: SignedInInstructor, path: string) => request(app).put(path).set("Cookie", who.cookie).send(mcqInput("Mine now"))],
		["DELETE", (app: Parameters<typeof request>[0], who: SignedInInstructor, path: string) => request(app).delete(path).set("Cookie", who.cookie).set(json)],
	])("answers %s exactly as for an unknown id, changing nothing", async (_method, attempt) => {
		const { app, ada, paths, unknown, questions, collections } = await crossOwnerSetup();
		const before = { questions: questions.all(), collections: collections.all() };
		const baseline = await attempt(app, ada, unknown);
		expect(baseline.status).toBe(404);
		expect(baseline.body).toEqual({ error: QUESTION_NOT_FOUND });

		for (const path of paths) {
			const res = await attempt(app, ada, path);
			expect(res.status, path).toBe(404);
			expect(res.text, path).toBe(baseline.text);
		}
		expect({ questions: questions.all(), collections: collections.all() }).toEqual(before);
	});
});

describe("GET /api/collections/:collectionId/questions/:questionId", () => {
	it("reads a question", async () => {
		const { app, ada, adas } = await setup();
		const question = await createQuestion(app, ada, adas.id);
		const res = await request(app).get(`${base(adas.id)}/${question.id.toUpperCase()}`).set("Cookie", ada.cookie).expect(200);
		expect(questionResponseSchema.parse(res.body).question).toEqual(question);
	});

	it("never takes 'order' for a question id", async () => {
		const { app, ada, adas } = await setup();
		for (const send of [
			() => request(app).get(`${base(adas.id)}/order`).set("Cookie", ada.cookie),
			() => request(app).delete(`${base(adas.id)}/order`).set("Cookie", ada.cookie).set(json),
		]) {
			const res = await send();
			expect(res.status).toBe(404);
			expect(res.body).toEqual({ error: QUESTION_NOT_FOUND });
		}
	});

	it("answers 500 without the content for a row that does not parse", async () => {
		const logged: string[] = [];
		const { app, ada, adas, questions } = await setup({ errors: { log: (line) => logged.push(line) } });
		const row = questions.insertRaw({ collectionId: adas.id, content: { options: [{ text: "SECRET", correct: 1 }] } });

		const res = await request(app).get(`${base(adas.id)}/${row.id}`).set("Cookie", ada.cookie).expect(500);

		expect(res.body).toEqual({ error: "Internal server error" });
		expect(logged.join("\n")).toContain(row.id);
		expect(logged.join("\n")).not.toContain("SECRET");
	});
});

describe("PUT /api/collections/:collectionId/questions/:questionId", () => {
	it("replaces prompt and content, keeping known option ids and the position", async () => {
		const clock = manualClock();
		const { app, ada, adas, collections } = await setup({ now: clock.now });
		await createQuestion(app, ada, adas.id);
		const question = await createQuestion(app, ada, adas.id, mcqInput("Q", 3));
		const [keep] = options(question);
		const collectionBefore = collections.all().find(({ id }) => id === adas.id)?.updatedAt;
		clock.advance(1000);

		const res = await request(app)
			.put(`${base(adas.id)}/${question.id}`)
			.set("Cookie", ada.cookie)
			.send({
				type: "io.github.m-messer.engageed.mcq",
				prompt: "New prompt",
				position: 0,
				content: { options: [{ text: "New", correct: true }, { id: keep.id, text: "Kept", correct: false }] },
			})
			.expect(200);

		const updated = questionResponseSchema.parse(res.body).question;
		expect(updated.prompt).toBe("New prompt");
		expect(updated.position).toBe(1);
		const [fresh, kept] = options(updated);
		expect(kept).toEqual({ id: keep.id, text: "Kept", correct: false });
		expect(options(question).map(({ id }) => id)).not.toContain(fresh.id);
		expect(options(updated)).toHaveLength(2);
		expect(updated.updatedAt).toBe(new Date(clock.now()).toISOString());
		expect(collections.all().find(({ id }) => id === adas.id)?.updatedAt).not.toBe(collectionBefore);
	});

	it("replaces the explanation and revealOnClose, resetting them to \"\" and false when the body leaves them out", async () => {
		const { app, ada, adas } = await setup();
		const question = await createQuestion(app, ada, adas.id, mcqInput("Q"));
		const replace = (body: object) =>
			request(app)
				.put(`${base(adas.id)}/${question.id}`)
				.set("Cookie", ada.cookie)
				.send({ ...mcqInput("Q"), ...body })
				.expect(200);

		const set = questionResponseSchema.parse((await replace({ explanation: "Now explained.", revealOnClose: true })).body).question;
		const reset = questionResponseSchema.parse((await replace({})).body).question;

		expect(set).toMatchObject({ explanation: "Now explained.", revealOnClose: true });
		expect(reset).toMatchObject({ explanation: "", revealOnClose: false });
	});

	it("answers 400 for an option id the question does not have, and changes nothing", async () => {
		const { app, ada, adas, questions } = await setup();
		const question = await createQuestion(app, ada, adas.id);
		const [keep] = options(question);

		const res = await request(app)
			.put(`${base(adas.id)}/${question.id}`)
			.set("Cookie", ada.cookie)
			.send({
				type: "io.github.m-messer.engageed.mcq",
				prompt: "Changed",
				content: { options: [{ id: keep.id, text: "Kept", correct: true }, { id: randomUUID(), text: "Foreign", correct: false }] },
			})
			.expect(400);

		expect(res.body).toEqual({ error: MCQ_UNKNOWN_OPTION });
		expect(await questions.get(ada.id, adas.id, question.id)).toEqual(question);
	});

	it("answers 400 for a duplicate option id", async () => {
		const { app, ada, adas } = await setup();
		const question = await createQuestion(app, ada, adas.id);
		const [first] = options(question);
		const res = await request(app)
			.put(`${base(adas.id)}/${question.id}`)
			.set("Cookie", ada.cookie)
			.send({ type: "io.github.m-messer.engageed.mcq", prompt: "Q", content: { options: [{ id: first.id, text: "A", correct: true }, { id: first.id, text: "B", correct: false }] } })
			.expect(400);
		expect(res.body).toEqual({ error: "Each option can appear only once." });
	});

	it("answers 409 while the question is open in a session, and takes the edit of one that only has responses", async () => {
		const { app, ada, adas, questions } = await setup();
		const answered = await createQuestion(app, ada, adas.id);
		const open = await createQuestion(app, ada, adas.id);
		questions.addResponse(answered.id);
		questions.openInSession(open.id);

		const one = await request(app).put(`${base(adas.id)}/${answered.id}`).set("Cookie", ada.cookie).send(mcqInput("X")).expect(200);
		expect(questionResponseSchema.parse(one.body).question).toMatchObject({ prompt: "X", hasResponses: true, inUse: false });
		const two = await request(app).put(`${base(adas.id)}/${open.id}`).set("Cookie", ada.cookie).send(mcqInput("X")).expect(409);
		expect(two.body).toEqual({ error: QUESTION_OPEN_NO_EDIT });
	});

	it("answers 400 when the store refuses a type change", async () => {
		const store: QuestionStore = { ...unusedQuestions, update: () => Promise.reject(new QuestionTypeChangeError()) };
		const { app, ada, adas } = await setup({ questions: store });
		const res = await request(app).put(`${base(adas.id)}/${randomUUID()}`).set("Cookie", ada.cookie).send(mcqInput()).expect(400);
		expect(res.body).toEqual({ error: QUESTION_TYPE_CHANGED });
	});

	it("answers 404 before looking at the body for an unknown question", async () => {
		const { app, ada, adas } = await setup();
		const res = await request(app).put(`${base(adas.id)}/not-a-uuid`).set("Cookie", ada.cookie).send({}).expect(404);
		expect(res.body).toEqual({ error: QUESTION_NOT_FOUND });
	});
});

describe("DELETE /api/collections/:collectionId/questions/:questionId", () => {
	it("deletes and closes up the positions", async () => {
		const { app, ada, adas } = await setup();
		const [a, b, c] = [await createQuestion(app, ada, adas.id), await createQuestion(app, ada, adas.id), await createQuestion(app, ada, adas.id)];

		await request(app).delete(`${base(adas.id)}/${b.id}`).set("Cookie", ada.cookie).set(json).expect(204);

		const res = await request(app).get(base(adas.id)).set("Cookie", ada.cookie).expect(200);
		expect(res.body.questions.map(({ id, position }: Question) => [id, position])).toEqual([
			[a.id, 0],
			[c.id, 1],
		]);
	});

	it("answers 409 while the question is open in a session, and deletes one that only has responses", async () => {
		const { app, ada, adas, questions } = await setup();
		const answered = await createQuestion(app, ada, adas.id);
		const open = await createQuestion(app, ada, adas.id);
		questions.addResponse(answered.id);
		questions.openInSession(open.id);

		await request(app).delete(`${base(adas.id)}/${answered.id}`).set("Cookie", ada.cookie).set(json).expect(204);
		const two = await request(app).delete(`${base(adas.id)}/${open.id}`).set("Cookie", ada.cookie).set(json).expect(409);
		expect(two.body).toEqual({ error: QUESTION_OPEN_NO_DELETE });
		const res = await request(app).get(base(adas.id)).set("Cookie", ada.cookie).expect(200);
		expect(questionListResponseSchema.parse(res.body).questions.map(({ id, position }) => [id, position])).toEqual([[open.id, 0]]);
	});
});

describe("PUT /api/collections/:collectionId/questions/order", () => {
	it("reorders and answers with the list in the new order", async () => {
		const { app, ada, adas } = await setup();
		const [a, b, c] = [await createQuestion(app, ada, adas.id), await createQuestion(app, ada, adas.id), await createQuestion(app, ada, adas.id)];

		const res = await request(app)
			.put(`${base(adas.id)}/order`)
			.set("Cookie", ada.cookie)
			.send({ questionIds: [b.id, c.id, a.id] })
			.expect(200);

		expect(questionListResponseSchema.parse(res.body).questions.map(({ id, position }) => [id, position])).toEqual([
			[b.id, 0],
			[c.id, 1],
			[a.id, 2],
		]);
	});

	it("answers 409 for a missing, extra, stale or foreign id and 400 for a duplicate", async () => {
		const { app, ada, bob, adas, bobs, questions } = await setup();
		const a = await createQuestion(app, ada, adas.id);
		const b = await createQuestion(app, ada, adas.id);
		const bobs1 = await createQuestion(app, bob, bobs.id);
		const before = questions.all();

		for (const questionIds of [[a.id], [a.id, b.id, randomUUID()], [a.id, bobs1.id]]) {
			const res = await request(app).put(`${base(adas.id)}/order`).set("Cookie", ada.cookie).send({ questionIds }).expect(409);
			expect(res.body).toEqual({ error: QUESTIONS_CHANGED });
		}
		const duplicate = await request(app).put(`${base(adas.id)}/order`).set("Cookie", ada.cookie).send({ questionIds: [a.id, a.id] }).expect(400);
		expect(duplicate.body).toEqual({ error: "Each question can appear only once." });
		await request(app).put(`${base(adas.id)}/order`).set("Cookie", ada.cookie).send({ questionIds: "nope" }).expect(400);
		expect(questions.all()).toEqual(before);
	});

	it("answers 404 for another instructor's collection", async () => {
		const { app, ada, bob, bobs } = await setup();
		const question = await createQuestion(app, bob, bobs.id);
		const res = await request(app).put(`${base(bobs.id)}/order`).set("Cookie", ada.cookie).send({ questionIds: [question.id] }).expect(404);
		expect(res.body).toEqual({ error: COLLECTION_NOT_FOUND });
	});
});

describe("the question routes in general", () => {
	it("need a signed-in instructor", async () => {
		const { app, adas } = await setup();
		await request(app).get(base(adas.id)).expect(401);
		await request(app).post(base(adas.id)).send(mcqInput()).expect(401);
	});

	it("answer 503 when Postgres is unavailable", async () => {
		const down = () => Promise.reject(new DependencyUnavailableError("postgres"));
		const store: QuestionStore = { list: down, create: down, get: down, update: down, delete: down, reorder: down };
		const { app, ada, adas } = await setup({ questions: store });
		for (const send of [
			() => request(app).get(base(adas.id)).set("Cookie", ada.cookie),
			() => request(app).post(base(adas.id)).set("Cookie", ada.cookie).send(mcqInput()),
			() => request(app).get(`${base(adas.id)}/${randomUUID()}`).set("Cookie", ada.cookie),
			() => request(app).put(`${base(adas.id)}/${randomUUID()}`).set("Cookie", ada.cookie).send(mcqInput()),
			() => request(app).delete(`${base(adas.id)}/${randomUUID()}`).set("Cookie", ada.cookie).set(json),
			() => request(app).put(`${base(adas.id)}/order`).set("Cookie", ada.cookie).send({ questionIds: [] }),
		]) {
			const res = await send();
			expect(res.status).toBe(503);
		}
	});
});
