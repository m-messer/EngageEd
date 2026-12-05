import type { StackAnswerTest } from "@engageed/shared";
import { latexToMaxima } from "./stack-latex.js";
import type { Checker, StackCheckSettings } from "./types.js";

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
 */

/** The input and the teacher answer every question uses. */
const INPUT = "ans1";
const TEACHER_ANSWER = "ta1";
const TREE = "prt1";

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
	const gradeUrl = `${options.url.replace(/\/+$/, "")}/grade`;
	const fetchWith = options.fetch ?? fetch;

	/** Whether the answer passes the answer test against the teacher answer, both as Maxima. */
	async function grade(
		answerMaxima: string,
		teacherMaxima: string,
		answerTest: StackAnswerTest,
		signal: AbortSignal,
	): Promise<boolean> {
		const response = await fetchWith(gradeUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				questionDefinition: questionDefinition(teacherMaxima, answerTest),
				seed: null,
				lang: "en",
				answers: { [INPUT]: answerMaxima },
			}),
			signal,
		});
		const body = (await response.json()) as { prtresults: Record<string, { score: number }> };
		return (body.prtresults[TREE]?.score ?? 0) >= 1;
	}

	return {
		async check(request, signal) {
			const answerMaxima = latexToMaxima(request.response);
			const teacherMaxima = request.references.map((reference) => latexToMaxima(reference));
			// One at a time: the first pass settles it.
			for (const reference of teacherMaxima) {
				if (await grade(answerMaxima, reference, request.settings.answerTest, signal)) {
					return { correct: true };
				}
			}
			return { correct: false };
		},
		async equivalent(first, second, _settings, signal) {
			// Grouping compares values whatever form the question judges.
			return grade(latexToMaxima(first), latexToMaxima(second), "AlgEquiv", signal);
		},
	};
}
