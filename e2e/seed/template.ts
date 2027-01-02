import type { CreateQuestionRequest } from "@engageed/shared";

/**
 * Test content for a development or homelab stack, so a person trying the
 * app by hand does not have to author it again after every rebuild. Each
 * collection is created through the API exactly as an instructor would
 * create it, so the API checks every question, and the checkers read every
 * maths answer, when it is saved.
 *
 * Every title starts with `TEMPLATE_PREFIX`, which is how a later run finds
 * the collections an earlier one made.
 */

export const TEMPLATE_PREFIX = "[Template] ";

export interface TemplateCollection {
	title: string;
	questions: CreateQuestionRequest[];
}

const MCQ = "io.github.m-messer.engageed.mcq";
const MATHS_EXPRESSION = "io.github.m-messer.engageed.maths-expression";
const STACK = "io.github.m-messer.engageed.stack";
const SHORT_ANSWER = "io.github.m-messer.engageed.short-answer";
const QA = "io.github.m-messer.engageed.qa";

/** The options of a multiple-choice question, each marked correct when its index is listed. */
function options(texts: string[], correctIndexes: number[]): { options: { text: string; correct: boolean }[] } {
	return { options: texts.map((text, index) => ({ text, correct: correctIndexes.includes(index) })) };
}

const everyType: TemplateCollection = {
	title: `${TEMPLATE_PREFIX}Every question type`,
	questions: [
		{
			type: MCQ,
			prompt: "Which planet is closest to the Sun?",
			explanation: "Mercury orbits at about 0.39 astronomical units.",
			content: options(["Mercury", "Venus", "Earth", "Mars"], [0]),
		},
		{
			type: MCQ,
			prompt: "How are you finding the module so far? (a poll: no option is correct)",
			content: options(["Going well", "Mostly fine", "Struggling a bit", "Lost"], []),
		},
		{
			type: MATHS_EXPRESSION,
			prompt: "Differentiate $x^2 + 3x$ with respect to $x$.",
			explanation: "Differentiate term by term: $\\frac{d}{dx}x^2 = 2x$ and $\\frac{d}{dx}3x = 3$.",
			content: { acceptedAnswers: ["2x+3"] },
		},
		{
			type: STACK,
			prompt: "Factorise $x^2 + 5x + 6$.",
			explanation: "Look for two numbers that add to 5 and multiply to 6.",
			content: { teacherAnswer: "(x+2)(x+3)", answerTest: "FacForm" },
		},
		{
			type: SHORT_ANSWER,
			prompt: "What is the capital of France?",
			content: { acceptedAnswers: ["Paris"] },
		},
		{
			type: QA,
			prompt: "What would you like to ask about today's material?",
			content: {},
		},
	],
};

const richText: TemplateCollection = {
	title: `${TEMPLATE_PREFIX}Rich text`,
	questions: [
		{
			type: MCQ,
			prompt: [
				"Which of these is **Euler's identity**?",
				"",
				"It links five constants: $e$, $i$, $\\pi$, $1$ and $0$.",
			].join("\n"),
			revealOnClose: true,
			content: options(["$e^{i\\pi} + 1 = 0$", "$e^{\\pi} = i$", "$i^2 = 1$", "$\\pi = e$"], [0]),
		},
		{
			type: MCQ,
			prompt: [
				"What does this function return for `total([1, 2, 3])`?",
				"",
				"```python",
				"def total(values):",
				"    result = 0",
				"    for value in values:",
				"        result += value",
				"    return result",
				"```",
			].join("\n"),
			explanation: "It adds each value to `result` in turn: $1 + 2 + 3 = 6$.",
			content: options(["`6`", "`3`", "`[1, 2, 3]`", "`None`"], [0]),
		},
		{
			type: MATHS_EXPRESSION,
			prompt: ["Evaluate the integral", "", "$$\\int_0^1 2x \\, dx$$"].join("\n"),
			explanation: "An antiderivative of $2x$ is $x^2$, and $1^2 - 0^2 = 1$.",
			content: { acceptedAnswers: ["1"] },
		},
		{
			type: SHORT_ANSWER,
			prompt: [
				"Name the data structure described below.",
				"",
				"| Operation | Cost |",
				"| --- | --- |",
				"| push | $O(1)$ |",
				"| pop | $O(1)$ |",
				"",
				"- Last in, first out",
				"- Often used for function calls",
			].join("\n"),
			content: { acceptedAnswers: ["stack", "call stack"] },
		},
		{
			type: MCQ,
			prompt: "Raw HTML stays text: <b>this is not bold</b>, and a [link](https://example.org) still works.",
			content: options(["Shown literally", "Rendered as HTML"], [0]),
		},
	],
};

const lecture: TemplateCollection = {
	title: `${TEMPLATE_PREFIX}Lecture: introduction to probability`,
	questions: [
		{
			type: MCQ,
			prompt: "Warm-up: have you met probability before?",
			content: options(["Yes, at school", "Yes, at university", "A little", "Not at all"], []),
		},
		{
			type: MCQ,
			prompt: "A fair coin is tossed. What is $P(\\text{heads})$?",
			revealOnClose: true,
			content: options(["$\\frac{1}{2}$", "$\\frac{1}{4}$", "$1$", "$0$"], [0]),
		},
		{
			type: MATHS_EXPRESSION,
			prompt: "Two fair coins are tossed. What is the probability both land heads?",
			explanation: "The tosses are independent, so $P = \\frac{1}{2} \\times \\frac{1}{2}$.",
			content: { acceptedAnswers: ["\\frac{1}{4}", "0.25"] },
		},
		{
			type: SHORT_ANSWER,
			prompt: "What do we call two events that cannot both happen?",
			content: { acceptedAnswers: ["mutually exclusive", "disjoint"] },
		},
		{
			type: QA,
			prompt: "Halfway: what's still unclear about independence?",
			content: {},
		},
		{
			type: STACK,
			prompt: "An event has probability $p$. Expand $(1 - p)^2$, the chance it happens in neither of two independent trials.",
			content: { teacherAnswer: "1-2p+p^2", answerTest: "Expanded" },
		},
		{
			type: MCQ,
			prompt: "Which of these are valid probabilities? Choose all that apply.",
			content: options(["$0$", "$0.5$", "$1$", "$1.5$", "$-0.1$"], [0, 1, 2]),
		},
		{
			type: SHORT_ANSWER,
			prompt: "In one word, how did today's lecture feel?",
			content: { acceptedAnswers: [] },
		},
	],
};

export const TEMPLATE: TemplateCollection[] = [everyType, richText, lecture];
