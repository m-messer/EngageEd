import { type Checker, CheckerRejectedError, CheckerUnavailableError, type PreviewResult } from "@engageed/plugin-sdk/server";
import { PREVIEW_LATEX_MAX_LENGTH } from "@engageed/plugin-sdk";
import { type StackAnswerTest, stackAnswerTestSchema } from "./schemas.js";
import { latexToMaxima } from "./stack-latex.js";

/**
 * The STACK adapter (ADR-012). It speaks to the STACK API, which runs STACK's
 * question engine on goemaxima, by posting each comparison to `/grade` as a
 * one-question Moodle XML quiz with the answer as Maxima.
 *
 * The question has one algebraic input, `ans1`, whose teacher answer `ta1`
 * is set in the question variables, and one potential response tree,
 * `prt1`, that runs the instructor's answer test on `ans1` against `ta1`.
 * Simplification is off throughout, so both answers keep the form they were
 * written in, which EqualComAss, FacForm and Expanded judge. Floats are
 * allowed, so a decimal answer is read rather than refused.
 *
 * Both answers reach the question through the LaTeX converter, whose output
 * holds only digits, letters, Maxima constants, arithmetic operators and
 * parentheses, so neither can add a statement to the question variables or
 * markup to the XML.
 *
 * A preview (ADR-014) posts the same question to `/validate` with the
 * student's answer as `ans1`. The API answers 200 with `validation`, HTML. An
 * element of the class `stackinputerror` means STACK cannot accept the
 * answer, even when the HTML also holds its reading (as it does for 1/0), so
 * it is looked for first. A readable answer's begins with a paragraph whose
 * display maths is STACK's reading, which the adapter answers as LaTeX.
 *
 * A converter refusal is marked as an unsupported form, since the maths may
 * be good but written in a form the converter does not read. A
 * `stackinputerror` and every other rejection from STACK stay unmarked: STACK
 * itself could not accept the answer.
 *
 * `/grade` answers 200 with `isgradable` false when STACK cannot read an
 * answer, and 500 with a message starting "Error(s) in question-variables"
 * when it cannot read the teacher answer; both are rejections. Every other
 * failure is unavailability. STACK echoes answers into its messages, so
 * every message here is the adapter's own.
 */

/** How STACK's message begins when it cannot read the teacher answer. */
const TEACHER_ANSWER_ERROR = "Error(s) in question-variables";

/** The input and the teacher answer every question uses. */
const INPUT = "ans1";
const TEACHER_ANSWER = "ta1";
const TREE = "prt1";

/** What a readable answer's validation says before STACK's reading, and what ends the reading. */
const READING_START = "interpreted as follows: \\[ ";
const READING_END = " \\]";

/** The class of the element STACK's validation holds for an answer it cannot accept. */
const INPUT_ERROR_CLASS = "stackinputerror";

/**
 * The settings the STACK checker takes: the answer test the instructor
 * chose, by its STACK name. The adapter refuses one it does not know.
 */
export interface StackCheckSettings {
	answerTest: string;
}

/** How to build the STACK adapter. */
export interface StackCheckerOptions {
	/** The base URL of the STACK API container, from the app's configuration. */
	url: string;
	/** The fetch to call it with; the global one when left out. */
	fetch?: typeof fetch;
}

/** One node of the response tree. */
interface TreeNode {
	answerTest: StackAnswerTest;
	testOptions: string;
	/** Whether a pass goes on to the next node rather than scoring 1. */
	passGoesOn: boolean;
}

/**
 * FacForm takes the variable to factor in: the teacher answer's first
 * variable, or x when it has none.
 */
const FACTOR_VARIABLE = `first(append(listofvars(${TEACHER_ANSWER}),[x]))`;

/** The response tree's nodes for an answer test. */
function treeFor(answerTest: StackAnswerTest): TreeNode[] {
	if (answerTest === "Expanded") {
		// Expanded judges only the form, so the value is checked first.
		return [
			{ answerTest: "AlgEquiv", testOptions: "", passGoesOn: true },
			{ answerTest: "Expanded", testOptions: "", passGoesOn: false },
		];
	}
	if (answerTest === "FacForm") {
		return [{ answerTest, testOptions: FACTOR_VARIABLE, passGoesOn: false }];
	}
	return [{ answerTest, testOptions: "", passGoesOn: false }];
}

function nodeXml(node: TreeNode, index: number): string {
	const trueNext = node.passGoesOn ? index + 1 : -1;
	const trueScore = node.passGoesOn ? 0 : 1;
	return [
		`<node><name>${index}</name><answertest>${node.answerTest}</answertest>`,
		`<sans>${INPUT}</sans><tans>${TEACHER_ANSWER}</tans><testoptions>${node.testOptions}</testoptions><quiet>1</quiet>`,
		`<truescoremode>=</truescoremode><truescore>${trueScore}</truescore><truenextnode>${trueNext}</truenextnode>`,
		`<trueanswernote>${TREE}-${index}-T</trueanswernote>`,
		"<falsescoremode>=</falsescoremode><falsescore>0</falsescore><falsenextnode>-1</falsenextnode>",
		`<falseanswernote>${TREE}-${index}-F</falseanswernote></node>`,
	].join("");
}

/** The question definition comparing `ans1` with a teacher answer, given as Maxima, under an answer test. */
function questionDefinition(teacherMaxima: string, answerTest: StackAnswerTest): string {
	return [
		'<quiz><question type="stack"><name><text>EngageEd</text></name>',
		`<questiontext format="html"><text>[[input:${INPUT}]] [[validation:${INPUT}]]</text></questiontext>`,
		`<questionvariables><text>${TEACHER_ANSWER}: ${teacherMaxima};</text></questionvariables>`,
		`<specificfeedback format="html"><text>[[feedback:${TREE}]]</text></specificfeedback>`,
		"<questionsimplify>0</questionsimplify>",
		`<input><name>${INPUT}</name><type>algebraic</type><tans>${TEACHER_ANSWER}</tans><forbidfloat>0</forbidfloat>`,
		"<requirelowestterms>0</requirelowestterms><checkanswertype>0</checkanswertype><insertstars>0</insertstars></input>",
		`<prt><name>${TREE}</name><autosimplify>0</autosimplify><feedbackstyle>1</feedbackstyle>`,
		...treeFor(answerTest).map(nodeXml),
		"</prt></question></quiz>",
	].join("");
}

/** Builds the STACK adapter over the STACK API at the URL. */
export function createStackChecker(options: StackCheckerOptions): Checker<StackCheckSettings> {
	const baseUrl = options.url.replace(/\/+$/, "");
	const gradeUrl = `${baseUrl}/grade`;
	const validateUrl = `${baseUrl}/validate`;
	const fetchWith = options.fetch ?? fetch;

	/** Whether the answer passes the answer test against the teacher answer, both as Maxima. */
	async function grade(
		answerMaxima: string,
		teacherMaxima: string,
		answerTest: StackAnswerTest,
		signal: AbortSignal,
	): Promise<boolean> {
		const { response, body } = await post(
			gradeUrl,
			{
				questionDefinition: questionDefinition(teacherMaxima, answerTest),
				seed: null,
				lang: "en",
				answers: { [INPUT]: answerMaxima },
			},
			signal,
		);
		if (!response.ok) {
			if (isRecord(body) && typeof body.message === "string" && body.message.startsWith(TEACHER_ANSWER_ERROR)) {
				throw new CheckerRejectedError("STACK could not read the teacher answer.");
			}
			throw new CheckerUnavailableError(`The STACK API answered HTTP ${response.status}.`);
		}
		if (!isRecord(body)) {
			throw new CheckerUnavailableError("The STACK API answered with a body that does not parse.");
		}
		if (body.isgradable === false) {
			throw new CheckerRejectedError("STACK could not grade the answer.");
		}
		if (body.isgradable !== true) {
			throw new CheckerUnavailableError("The STACK API answered without saying whether the answer was gradable.");
		}
		const tree = isRecord(body.prtresults) ? body.prtresults[TREE] : undefined;
		if (!isRecord(tree) || typeof tree.score !== "number") {
			throw new CheckerUnavailableError("The STACK API answered without the response tree's score.");
		}
		return tree.score >= 1;
	}

	/** Posts a JSON body and gives back the HTTP response and its parsed body. */
	async function post(url: string, payload: object, signal: AbortSignal): Promise<{ response: Response; body: unknown }> {
		try {
			const response = await fetchWith(url, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
				signal,
			});
			return { response, body: parseJson(await response.text()) };
		} catch (error) {
			if (signal.aborted) {
				throw error;
			}
			throw new CheckerUnavailableError("The STACK API could not be reached.");
		}
	}

	return {
		async check(request, signal) {
			const answerTest = knownAnswerTest(request.settings.answerTest);
			const answerMaxima = latexToMaxima(request.response);
			const teacherMaxima = request.references.map((reference) => latexToMaxima(reference));
			// One at a time: the first pass settles it.
			for (const reference of teacherMaxima) {
				if (await grade(answerMaxima, reference, answerTest, signal)) {
					return { correct: true };
				}
			}
			return { correct: false };
		},
		async equivalent(first, second, _settings, signal) {
			// Grouping compares values whatever form the question judges.
			return grade(latexToMaxima(first), latexToMaxima(second), "AlgEquiv", signal);
		},
		async preview(answer, _settings, signal) {
			const answerMaxima = latexToMaxima(answer);
			const { response, body } = await post(
				validateUrl,
				{
					// The answer test is not run, so the answer stands as its own teacher answer.
					questionDefinition: questionDefinition(answerMaxima, "AlgEquiv"),
					seed: null,
					lang: "en",
					answers: { [INPUT]: answerMaxima },
					inputName: INPUT,
				},
				signal,
			);
			if (!response.ok) {
				throw new CheckerUnavailableError(`The STACK API answered HTTP ${response.status}.`);
			}
			if (!isRecord(body) || typeof body.validation !== "string") {
				throw new CheckerUnavailableError("The STACK API answered without a validation.");
			}
			return readingOf(body.validation);
		},
	};
}

/**
 * The settings' answer test, when it is one of STACK's that the adapter
 * runs. Any other is refused before STACK is called, since the name goes
 * into the question definition's XML.
 */
function knownAnswerTest(answerTest: string): StackAnswerTest {
	const parsed = stackAnswerTestSchema.safeParse(answerTest);
	if (!parsed.success) {
		throw new CheckerRejectedError("The settings name an answer test the STACK adapter does not run.");
	}
	return parsed.data;
}

/** STACK's reading of an answer, from its validation HTML, as a preview answers it. */
function readingOf(validation: string): PreviewResult {
	if (validation.includes(INPUT_ERROR_CLASS)) {
		throw new CheckerRejectedError("STACK could not read the answer.");
	}
	const start = validation.indexOf(READING_START);
	const end = start === -1 ? -1 : validation.indexOf(READING_END, start + READING_START.length);
	if (end === -1) {
		throw new CheckerUnavailableError("The STACK API answered a validation without its reading.");
	}
	const reading = validation.slice(start + READING_START.length, end);
	if (reading === "" || reading.length > PREVIEW_LATEX_MAX_LENGTH || reading.includes("<") || reading.includes("&")) {
		throw new CheckerUnavailableError("The STACK API answered a reading that cannot be shown.");
	}
	return { reading };
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
