import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A fake of the STACK API (the `stackmaths/stackapi` image, a Slim PHP app
 * on port 80). It records each request and answers as the real API does:
 * JSON with HTTP 200 for a graded or ungradable answer, and JSON
 * `{ message }` with an error status when it cannot load the question or
 * reach Maxima. Tests choose what each request answers.
 *
 * The replies below were recorded from stackmaths/stackapi:2026101500-1 on
 * mathinstitut/goemaxima:2026101500-1.2.1.
 */

/** One request the fake received. */
export interface RecordedStackRequest {
	method: string;
	path: string;
	contentType: string;
	/** The body, parsed as JSON; undefined when it does not parse. */
	body: GradeRequest | undefined;
}

/** The `/grade` and `/validate` requests, as far as the tests look into it. */
export interface GradeRequest {
	questionDefinition?: string;
	seed?: unknown;
	lang?: string;
	answers?: Record<string, string>;
	/** Which input `/validate` validates. */
	inputName?: string;
	[key: string]: unknown;
}

/** What the fake answers: the raw HTTP status and body. */
export interface StackReply {
	httpStatus?: number;
	rawBody: string;
	contentType?: string;
}

/** Decides the reply to one request. Returning `"hang"` never answers. */
export type StackHandler = (request: RecordedStackRequest) => StackReply | "hang";

/** A running fake STACK API. */
export interface FakeStackApi {
	/** The base URL to give the adapter, without a trailing slash. */
	url: string;
	requests: RecordedStackRequest[];
	/** Replaces how the fake answers. */
	answerWith(handler: StackHandler): void;
	close(): Promise<void>;
}

/**
 * A graded answer, as `/grade` answers it for a one-input, one-tree
 * question: the tree's score is 1 when the answer passes and 0 when not.
 */
export function gradedReply(score: 0 | 1, answerNotes: string[] = [score === 1 ? "prt1-0-T" : "prt1-0-F"]): StackReply {
	return {
		rawBody: JSON.stringify({
			isgradable: true,
			score,
			scores: { prt1: score, total: score },
			scoreweights: { prt1: 1, total: "1" },
			specificfeedback: "[[feedback:prt1]]",
			prts: {
				prt1:
					score === 1
						? '<div class="correct"><p><span style="font-size: 1.5em; color:green;"><i class="fa fa-check"></i></span> Correct answer, well done.</p></div>'
						: '<div class="incorrect"><p><span style="font-size: 1.5em; color:red;"><i class="fa fa-times"></i></span> Incorrect answer.</p></div>',
			},
			prtresults: {
				prt1: {
					score,
					penalty: score === 1 ? 0 : 0.1,
					answernotes: answerNotes,
					prtanswernotes: answerNotes.filter((note) => note.startsWith("prt1-")),
					errors: [],
					fverrors: [],
				},
			},
			gradingassets: {},
			responsesummary: "Seed: -1; ans1: x [valid]; prt1: !",
			iframes: [],
		}),
	};
}

/**
 * What `/grade` answers when it cannot read the student's answer (such as
 * `2*(x+`), when the teacher answer evaluates to nonsense (such as `1/0`),
 * and when Maxima ran past STACK's own CAS timeout.
 */
export function ungradableReply(): StackReply {
	return {
		rawBody: JSON.stringify({
			isgradable: false,
			score: null,
			scores: null,
			scoreweights: null,
			specificfeedback: null,
			prts: null,
			prtresults: [],
			gradingassets: null,
			responsesummary: null,
			iframes: null,
		}),
	};
}

/**
 * What `/validate` answers for an answer STACK can read: HTML whose first
 * paragraph gives STACK's reading as display LaTeX, then a hidden field with
 * the Maxima and a list of the variables found. Recorded for `2*x*y`.
 */
export function readableValidationReply(readBack = "2\\cdot x\\cdot y"): StackReply {
	return validationReply(
		`<p>Your last answer was interpreted as follows: \\[ ${readBack} \\]</p><input type="hidden" name="ans1_val" value="2*x*y" />The variables found in your answer were: \\( \\left[ x , y \\right]\\) `,
	);
}

/**
 * What `/validate` answers for an answer STACK cannot read, as recorded for
 * `x^`: the answer is echoed as a syntax example and an element with the
 * class `stackinputerror` says why.
 */
export function unreadableValidationReply(): StackReply {
	return validationReply(
		'<p>Your last answer was interpreted as follows: <span class="stacksyntaxexample">x^</span></p><input type="hidden" name="ans1_val" value="x^" /><div class="alert alert-danger stackinputerror">This answer is invalid. \'^\' is an invalid final character in <span class="stacksyntaxexample">x^</span></div>',
	);
}

/**
 * What `/validate` answers for an answer STACK reads but finds invalid, as
 * recorded for `1/0`: the reading is there, and so is the error element.
 */
export function invalidButReadValidationReply(): StackReply {
	return validationReply(
		'<p>Your last answer was interpreted as follows: \\[ \\frac{1}{0} \\]</p><input type="hidden" name="ans1_val" value="((1)/(0))" /><div class="alert alert-danger stackinputerror">This answer is invalid. Division by zero.</div>',
	);
}

/** A `/validate` answer with the given HTML, in the JSON the API wraps it in. */
export function validationReply(validation: string): StackReply {
	return { rawBody: JSON.stringify({ validation, iframes: [] }) };
}

/** A STACK error: JSON `{ message }` with an error status. */
export function stackError(httpStatus: number, message: string): StackReply {
	return { httpStatus, rawBody: JSON.stringify({ message }) };
}

/**
 * What STACK answers when the teacher answer in the question variables does
 * not parse or calls a forbidden function. It echoes part of the question
 * variables, so the adapter must not copy it.
 */
export function invalidTeacherAnswerReply(echo = "2*(x+"): StackReply {
	return stackError(
		500,
		`Error(s) in question-variables: Expected "(", "[", "{", "|", "ATOM", "PREFIX_OP", "PROGRAM_FLOW", received ";". (At about line 1 character 11.) ${echo}`,
	);
}

/** What STACK answers when Maxima cannot be reached, and for a body it cannot read. */
export function processingErrorReply(): StackReply {
	return stackError(500, "An Error occured while processing the question");
}

/** The parts of a Moodle XML STACK question definition the tests look at. */
export interface StackDefinition {
	questionCount: number;
	questionType: string | undefined;
	/** The text of `<questionvariables>`. */
	questionVariables: string;
	/** The value assigned to `ta1` in the question variables, without spaces or the trailing semicolon. */
	teacherAnswer: string | undefined;
	questionSimplify: string | undefined;
	inputs: { name?: string; type?: string; tans?: string; forbidFloat?: string }[];
	prts: { name?: string; nodes: { answerTest?: string; sans?: string; tans?: string; testOptions: string }[] }[];
}

/** Reads the parts the tests look at out of a Moodle XML question definition. */
export function readStackDefinition(xml: string): StackDefinition {
	const questions = [...xml.matchAll(/<question\b([^>]*)>/g)];
	const typeMatch = questions[0]?.[1]?.match(/\btype\s*=\s*"([^"]*)"/);
	const questionVariables = textOf(firstElement(xml, "questionvariables") ?? "");
	const assignment = questionVariables.replace(/\s+/g, "").match(/(?:^|;)ta1:(.*?);/);
	return {
		questionCount: questions.length,
		questionType: typeMatch?.[1],
		questionVariables,
		teacherAnswer: assignment?.[1],
		questionSimplify: valueOf(xml, "questionsimplify", ["input", "prt"]),
		inputs: elements(xml, "input").map((input) => ({
			name: valueOf(input, "name"),
			type: valueOf(input, "type"),
			tans: valueOf(input, "tans"),
			forbidFloat: valueOf(input, "forbidfloat"),
		})),
		prts: elements(xml, "prt").map((prt) => ({
			name: valueOf(prt, "name", ["node"]),
			nodes: elements(prt, "node").map((node) => ({
				answerTest: valueOf(node, "answertest"),
				sans: valueOf(node, "sans"),
				tans: valueOf(node, "tans"),
				testOptions: valueOf(node, "testoptions") ?? "",
			})),
		})),
	};
}

function elements(xml: string, tag: string): string[] {
	return [...xml.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "g"))].map((match) => match[1] ?? "");
}

function firstElement(xml: string, tag: string): string | undefined {
	return elements(xml, tag)[0];
}

/** The text of an element, outside the named child elements, with any `<text>` and CDATA unwrapped. */
function valueOf(xml: string, tag: string, skipping: string[] = []): string | undefined {
	let outside = xml;
	for (const child of skipping) {
		outside = outside.replace(new RegExp(`<${child}\\b[^>]*>[\\s\\S]*?</${child}>`, "g"), "");
	}
	const element = firstElement(outside, tag);
	return element === undefined ? undefined : textOf(element).trim();
}

function textOf(element: string): string {
	const text = element.match(/<text\b[^>]*>([\s\S]*?)<\/text>/)?.[1] ?? element;
	return text
		.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

/** Starts a fake STACK API on a free port of 127.0.0.1. */
export async function startFakeStackApi(handler: StackHandler): Promise<FakeStackApi> {
	const requests: RecordedStackRequest[] = [];
	let currentHandler = handler;
	const hanging = new Set<ServerResponse>();

	const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
		});
		request.on("end", () => {
			const text = Buffer.concat(chunks).toString("utf8");
			let body: GradeRequest | undefined;
			try {
				body = JSON.parse(text) as GradeRequest;
			} catch {
				body = undefined;
			}
			const recorded: RecordedStackRequest = {
				method: request.method ?? "",
				path: request.url ?? "",
				contentType: request.headers["content-type"] ?? "",
				body,
			};
			requests.push(recorded);
			if (recorded.method !== "POST" || !["/grade", "/validate", "/render"].includes(recorded.path)) {
				response.writeHead(404, { "Content-Type": "application/json" });
				response.end(JSON.stringify({ message: "404 Not Found" }));
				return;
			}
			const reply = currentHandler(recorded);
			if (reply === "hang") {
				hanging.add(response);
				response.on("close", () => {
					hanging.delete(response);
				});
				return;
			}
			response.writeHead(reply.httpStatus ?? 200, { "Content-Type": reply.contentType ?? "application/json" });
			response.end(reply.rawBody);
		});
	});

	await new Promise<void>((resolve) => {
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address() as AddressInfo;

	return {
		url: `http://127.0.0.1:${address.port}`,
		requests,
		answerWith(next) {
			currentHandler = next;
		},
		close() {
			for (const response of hanging) {
				response.destroy();
			}
			server.closeAllConnections();
			return new Promise((resolve) => {
				server.close(() => resolve());
			});
		},
	};
}
