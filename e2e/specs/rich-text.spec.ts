import { type CreateQuestionRequest, joinPath } from "@engageed/shared";
import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";
import { expect, expectAccessible, test, uniqueTitle } from "../fixtures.js";

// F9 "maths and code in question text" end to end. Alice seeds a question
// whose prompt holds inline maths, display maths and a Python block, and
// whose options hold a fraction and inline code. It renders with KaTeX and
// Shiki in her question list, on her session page and in her results, and on
// a student's 360px phone, where long maths and code scroll inside their own
// keyboard-reachable boxes and the page never scrolls sideways (criteria 1,
// 2, 3 and 6). The student answers from the keyboard. Their display name,
// made of HTML and maths, shows literally (criterion 7). Typed HTML and
// javascript: links never run (criterion 4). Every page passes axe and the
// browser reports no Content-Security-Policy violation (criterion 9).
//
// Rendered maths and highlighting have no role or name of their own, so this
// spec finds them by the classes KaTeX and Shiki give them (katex, shiki) and
// by tag (math, code, img, script); everything a person uses is found by role
// and name.

const PHONE = { width: 360, height: 740 };
const SENT = "Answer sent. You can change it until the question closes.";
/** The worker tallies answers in batches: give a count time to arrive. */
const TALLY = { timeout: 20_000 };
/** Shiki loads lazily, after the plain code has shown. */
const HIGHLIGHT = { timeout: 15_000 };

/** Plain words from the prompt, to find the elements that hold it. */
const PROMPT_WORDS = "which of these is a value of";

/** Inline maths, a display equation and a code line both too wide for a phone. */
const PROMPT = [
	`If $x^2 = 4$, ${PROMPT_WORDS} $x$?`,
	"",
	"$$x = \\pm\\sqrt{4} = \\pm 2 \\quad\\text{since}\\quad (-2)^2 = 2^2 = 4 = a + b + c + d + e + f + g + h + i + j + k + l + m + n + o + p$$",
	"",
	"```python",
	"def check_both_square_roots_of_four(candidate_value_for_x): return candidate_value_for_x * candidate_value_for_x == 4",
	"```",
].join("\n");

const FRACTION = "$\\frac12$";
const CODE_OPTION = "`code`";
const NEITHER = "Neither";

/** A display name of HTML and maths: it must show exactly as typed. */
const STUDENT_NAME = "<b>$x$</b>";

function richQuestion(): CreateQuestionRequest {
	return {
		type: "io.github.m-messer.engageed.mcq",
		prompt: PROMPT,
		content: {
			options: [
				{ text: FRACTION, correct: true },
				{ text: CODE_OPTION, correct: false },
				{ text: NEITHER, correct: false },
			],
		},
	};
}

/** Typed HTML and a javascript: link, in a prompt and an option, beside maths that must still render. */
const XSS_WORDS = "Click the link";
const XSS_PROMPT = `${XSS_WORDS} [x](javascript:window.__xss=1), see <img src=x onerror="window.__xss=1"> <script>window.__xss=1</script> and $y$`;
const XSS_OPTION = "<img src=x onerror=\"window.__xss=1\">";
const XSS_LINK_OPTION = "[link](javascript:window.__xss=1)";

const nameField = (page: Page) => page.getByRole("textbox", { name: /name/i });
const sendButton = (page: Page) => page.getByRole("button", { name: /^Send answer$/ });
const resultsRegion = (page: Page) => page.getByRole("region", { name: /results/i });
/** The fraction option's name: the formula's spoken label (ADR-005), not its flattened MathML digits. */
const fractionName = /\bone half\b/i;

const equationBox = (scope: Page | Locator) => scope.getByRole("group", { name: "Equation" });
const codeBox = (scope: Page | Locator) => scope.getByRole("group", { name: "Code" });

/** True when the page scrolls sideways at its current width. */
const scrollsSideways = (page: Page) =>
	page.evaluate<boolean>("document.documentElement.scrollWidth > document.documentElement.clientWidth");

/**
 * Records every Content-Security-Policy violation the page reports, from the
 * console (which outlives navigations) and from securitypolicyviolation
 * events in each document. A string script, as the other specs pass to
 * evaluate: this workspace has no DOM types.
 */
async function watchContentSecurityPolicy(page: Page): Promise<() => Promise<string[]>> {
	const fromConsole: string[] = [];
	page.on("console", (message) => {
		if (/Content[ -]Security[ -]Policy/i.test(message.text())) {
			fromConsole.push(message.text());
		}
	});
	await page.addInitScript(`
		window.__cspViolations = [];
		document.addEventListener("securitypolicyviolation", (event) => {
			window.__cspViolations.push(event.violatedDirective + " " + event.blockedURI);
		});
	`);
	return async () => [...fromConsole, ...(await page.evaluate<string[]>("window.__cspViolations ?? []"))];
}

/**
 * Passes axe and has reported no Content-Security-Policy violation so far.
 * Each formula's spoken label arrives after the maths renders (ADR-005), so
 * axe waits for every one: a control named only by maths has no name before.
 */
async function expectCleanPage(page: Page, violations: () => Promise<string[]>, what: string) {
	await expect(page.locator(".katex-mathml math:not([aria-label])"), `${what}: every formula has its spoken label`).toHaveCount(0, HIGHLIGHT);
	await expectAccessible(page);
	expect(await violations(), `${what}: Content-Security-Policy violations`).toEqual([]);
}

/** Checks a phone page fits 360px, passes axe and has had no CSP violation. */
async function expectPhoneReady(page: Page, violations: () => Promise<string[]>, what: string) {
	expect(await scrollsSideways(page), `${what} fits 360px without scrolling sideways`).toBe(false);
	await expectCleanPage(page, violations, what);
}

/** Criteria 1 and 2: the prompt's maths render with MathML and its Python block is highlighted. */
async function expectRenderedPrompt(scope: Locator) {
	await expect(scope.locator(".katex").first()).toBeVisible();
	await expect(scope.locator(".katex math").first()).toBeAttached();
	await expect(equationBox(scope)).toBeVisible();
	await expect(equationBox(scope).locator(".katex-display")).toBeVisible();
	await expect(codeBox(scope)).toBeVisible();
	await expect(codeBox(scope).locator("pre.shiki")).toBeVisible(HIGHLIGHT);
	await expect(codeBox(scope)).toContainText("check_both_square_roots_of_four");
	await expect(scope).not.toContainText("$$");
	await expect(scope).not.toContainText("```");
}

/** Criterion 3: the options' maths and inline code render, with no TeX or backticks left as text. */
async function expectRenderedOptions(scope: Locator) {
	await expect(scope.locator("code").filter({ hasText: /^code$/ })).toBeVisible();
	await expect(scope).not.toContainText(FRACTION);
	await expect(scope).not.toContainText(CODE_OPTION);
}

/** Criterion 6: the box scrolls sideways inside itself, and the keyboard scrolls it. */
async function expectKeyboardScrollable(page: Page, box: Locator, what: string) {
	await expect(box).toBeFocused();
	const overflow = await box.evaluate((element) => element.scrollWidth - element.clientWidth);
	expect(overflow, `${what} is wider than its box on a phone`).toBeGreaterThan(0);
	for (let press = 0; press < 5; press++) {
		await page.keyboard.press("ArrowRight");
	}
	await expect.poll(async () => box.evaluate((element) => element.scrollLeft), { message: `${what} scrolls with the arrow keys` }).toBeGreaterThan(0);
}

/** Presses Tab until `target` has focus, as a keyboard user would. */
async function tabTo(page: Page, target: Locator, what: string) {
	for (let i = 0; i < 25; i++) {
		try {
			await expect(target).toBeFocused({ timeout: 200 });
			return;
		} catch {
			await page.keyboard.press("Tab");
		}
	}
	await expect(target, `${what} is reached with Tab`).toBeFocused();
}

/** A student's phone: a browser context of its own, never signed in. */
async function phone(browser: Browser, colorScheme: "light" | "dark" = "light"): Promise<BrowserContext> {
	return browser.newContext({ viewport: PHONE, colorScheme });
}

/** Joins by the session's link with this display name. */
async function join(student: Page, joinCode: string, name: string) {
	await student.goto(joinPath(joinCode));
	await nameField(student).fill(name);
	await nameField(student).press("Enter");
}

/** `window.__xss` is still unset: nothing the instructor typed has run. */
async function expectNothingRan(page: Page) {
	expect(await page.evaluate<string>("typeof window.__xss"), "window.__xss stays unset").toBe("undefined");
}

test("maths and code render in every view, and a student answers them from the keyboard on a phone", async ({ alice, browser }, testInfo) => {
	const { page } = alice;
	const instructorViolations = await watchContentSecurityPolicy(page);
	const title = uniqueTitle(testInfo, "Rich text");
	const collection = await alice.createCollection(title);
	await alice.createQuestion(collection.id, richQuestion());

	// The question list.
	await page.goto(`/collections/${collection.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	const listed = page.getByRole("listitem").filter({ hasText: PROMPT_WORDS });
	await expectRenderedPrompt(listed);
	await expectRenderedOptions(listed.getByRole("list", { name: "Options" }));
	await expectCleanPage(page, instructorViolations, "the question list");

	// The session page, before and once the question is open.
	const session = await alice.startSession(collection.id);
	await page.goto(`/sessions/${session.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	const sessionItem = page.getByRole("listitem").filter({ hasText: PROMPT_WORDS });
	await expectRenderedPrompt(sessionItem);
	await expectCleanPage(page, instructorViolations, "the session page");
	await page.getByRole("button", { name: "Open question 1" }).click();
	await expect(page.getByRole("button", { name: "Close question" })).toBeVisible();
	await expectRenderedPrompt(resultsRegion(page));
	await expect(resultsRegion(page).getByRole("progressbar", { name: fractionName })).toBeVisible();
	await expect(resultsRegion(page).getByRole("progressbar", { name: "code" })).toBeVisible();
	await expectRenderedOptions(resultsRegion(page));
	await expectCleanPage(page, instructorViolations, "the results");

	const context = await phone(browser);
	try {
		const student = await context.newPage();
		const studentViolations = await watchContentSecurityPolicy(student);
		await join(student, session.joinCode, STUDENT_NAME);

		// Criterion 7: the name shows as typed, never as bold text or maths.
		await expect(student.getByText(/You[’']re in as <b>\$x\$<\/b>/)).toBeVisible();
		await expect(student.locator("b, strong").filter({ hasText: "$x$" })).toHaveCount(0);

		// A short heading, then the rendered prompt, which takes focus and names the answers.
		await expect(student.getByRole("heading", { level: 1, name: "Question" })).toBeVisible();
		await expect(student.getByRole("heading", { name: new RegExp(PROMPT_WORDS) })).toHaveCount(0);
		const answers = student.getByRole("radiogroup", { name: new RegExp(PROMPT_WORDS) });
		await expect(answers).toBeVisible();
		await expect(student.locator(":focus")).toContainText(PROMPT_WORDS);
		const prompt = student.locator("[tabindex='-1']").filter({ hasText: PROMPT_WORDS });
		await expectRenderedPrompt(prompt);

		const fraction = student.getByRole("radio", { name: fractionName });
		const code = student.getByRole("radio", { name: "code", exact: true });
		const neither = student.getByRole("radio", { name: NEITHER });
		await expect(fraction).toBeVisible();
		await expect(code).toBeVisible();
		await expect(neither).toBeVisible();
		await expectRenderedOptions(answers);
		await expectPhoneReady(student, studentViolations, "the student's question");

		// From the keyboard only: the equation and code boxes scroll, then choose the code option and send.
		await tabTo(student, equationBox(prompt), "the equation's box");
		await expectKeyboardScrollable(student, equationBox(prompt), "the display equation");
		await tabTo(student, codeBox(prompt), "the code's box");
		await expectKeyboardScrollable(student, codeBox(prompt), "the code line");
		expect(await scrollsSideways(student), "scrolling a box never scrolls the page").toBe(false);
		await tabTo(student, fraction, "the first option");
		await student.keyboard.press("ArrowDown");
		await expect(code).toBeChecked();
		await expect(code).toBeFocused();
		await student.keyboard.press("Tab");
		await expect(sendButton(student)).toBeFocused();
		await student.keyboard.press("Enter");
		await expect(student.getByText(SENT)).toBeVisible();
		await expectPhoneReady(student, studentViolations, "the sent answer");

		// Alice's results count it, under rendered option text.
		await expect(resultsRegion(page)).toContainText(/(?<!\d)1 response\b/, TALLY);
		await expect(resultsRegion(page).getByRole("progressbar", { name: "code" })).toHaveAttribute("aria-valuenow", "100", TALLY);
		await expectRenderedOptions(resultsRegion(page));

		// No instructor view lists participants yet: wherever the name could reach Alice it must not become markup.
		await expect(page.locator("b, strong").filter({ hasText: "$x$" })).toHaveCount(0);
		await expectCleanPage(page, instructorViolations, "the results with an answer");
	} finally {
		await context.close();
	}
});

test("typed HTML and javascript: links in question text never run, for the instructor or the student", async ({ alice, browser }, testInfo) => {
	const { page } = alice;
	const instructorViolations = await watchContentSecurityPolicy(page);
	const title = uniqueTitle(testInfo, "Rich text XSS");
	const collection = await alice.createCollection(title);
	const question = await alice.createQuestion(collection.id, {
		type: "io.github.m-messer.engageed.mcq",
		prompt: XSS_PROMPT,
		content: { options: [{ text: XSS_OPTION, correct: true }, { text: XSS_LINK_OPTION, correct: false }] },
	});

	await page.goto(`/collections/${collection.id}`);
	await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
	const listed = page.getByRole("listitem").filter({ hasText: XSS_WORDS });
	// The maths beside the HTML proves the text went through the renderer.
	await expect(listed.locator(".katex").first()).toBeVisible();
	await expect(listed.getByText("<img src=x onerror=\"window.__xss=1\">").first()).toBeVisible();
	await expect(listed.locator("img, script")).toHaveCount(0);
	await expect(listed.locator(".rich-text").getByRole("link")).toHaveCount(0);
	await listed.getByText("[x](javascript:window.__xss=1)").click();
	await listed.getByText(XSS_LINK_OPTION).click();
	await expectNothingRan(page);
	await expectCleanPage(page, instructorViolations, "the question list with typed HTML");

	const session = await alice.startSession(collection.id);
	const open = await alice.request.put(`/api/sessions/${session.id}/current-question`, { data: { questionId: question.id } });
	expect(open.status(), await open.text()).toBe(200);

	const context = await phone(browser);
	try {
		const student = await context.newPage();
		const studentViolations = await watchContentSecurityPolicy(student);
		await join(student, session.joinCode, "Sam Student");
		await expect(student.getByRole("heading", { level: 1, name: "Question" })).toBeVisible();
		const prompt = student.locator("[tabindex='-1']").filter({ hasText: XSS_WORDS });
		await expect(prompt.locator(".katex").first()).toBeVisible();
		await expect(student.locator("main img, main script")).toHaveCount(0);
		await expect(prompt.getByRole("link")).toHaveCount(0);
		await prompt.getByText("[x](javascript:window.__xss=1)").click();
		const typedHtml = student.getByRole("radio", { name: XSS_OPTION });
		await typedHtml.focus();
		await student.keyboard.press("Space");
		await expect(typedHtml).toBeChecked();
		await student.getByText(XSS_LINK_OPTION).click();
		await expect(student.getByRole("radio", { name: XSS_LINK_OPTION })).toBeChecked();
		await expectNothingRan(student);
		await expectPhoneReady(student, studentViolations, "the student's question with typed HTML");
	} finally {
		await context.close();
	}
});

test("in a dark colour scheme code takes its dark colours, and the views still pass axe", async ({ alice, browser }, testInfo) => {
	const { page } = alice;
	const instructorViolations = await watchContentSecurityPolicy(page);
	const collection = await alice.createCollection(uniqueTitle(testInfo, "Rich text dark"));
	const question = await alice.createQuestion(collection.id, richQuestion());

	// The same token's colour under each scheme: Shiki's dual themes switch without re-rendering.
	await page.emulateMedia({ colorScheme: "light" });
	await page.goto(`/collections/${collection.id}`);
	const listed = page.getByRole("listitem").filter({ hasText: PROMPT_WORDS });
	const token = codeBox(listed).locator("pre.shiki span[style]").filter({ hasText: "def" }).first();
	await expect(token).toBeVisible(HIGHLIGHT);
	const tokenColour = () => token.evaluate((element) => element.ownerDocument.defaultView!.getComputedStyle(element).color);
	const light = await tokenColour();
	await page.emulateMedia({ colorScheme: "dark" });
	await expect.poll(tokenColour, { message: "the keyword's colour changes with the scheme" }).not.toBe(light);
	await expectRenderedPrompt(listed);
	await expectCleanPage(page, instructorViolations, "the dark question list");

	const session = await alice.startSession(collection.id);
	const open = await alice.request.put(`/api/sessions/${session.id}/current-question`, { data: { questionId: question.id } });
	expect(open.status(), await open.text()).toBe(200);
	await page.goto(`/sessions/${session.id}`);
	await expectRenderedPrompt(resultsRegion(page));
	await expectCleanPage(page, instructorViolations, "the dark session page");

	const context = await phone(browser, "dark");
	try {
		const student = await context.newPage();
		const studentViolations = await watchContentSecurityPolicy(student);
		await join(student, session.joinCode, "Dee Dark");
		await expect(student.getByRole("heading", { level: 1, name: "Question" })).toBeVisible();
		await expectRenderedPrompt(student.locator("[tabindex='-1']").filter({ hasText: PROMPT_WORDS }));
		await expectPhoneReady(student, studentViolations, "the dark student's question");
	} finally {
		await context.close();
	}
});

// Criterion 8: the editor shows a live preview below the prompt and below
// each option, rendered as the student will see it. Each preview is a group
// named "Preview of the question" or "Preview of option N"; it is neither a
// tab stop nor a live region, and an empty field has none.
test.describe("the question editor's live preview", () => {
	/** What the instructor types: inline maths, a display fraction and a Python line too wide for a phone. */
	const EDITOR_PROMPT = [
		`If $x^2 = 4$, ${PROMPT_WORDS} $x$?`,
		"",
		"$$\\frac{1}{2}$$",
		"",
		"```python",
		"def check_both_square_roots_of_four(candidate_value_for_x): return candidate_value_for_x * candidate_value_for_x == 4",
		"```",
	].join("\n");
	const ROOT_OPTION = "$\\sqrt{2}$";
	/** The square root option's name: its formula's spoken label. */
	const rootName = /square root/i;

	const promptField = (page: Page) => page.getByRole("textbox", { name: "Question", exact: true });
	const optionField = (page: Page, number: number) => page.getByRole("textbox", { name: `Option ${number}`, exact: true });
	const anyPreview = (page: Page) => page.getByRole("group", { name: /^Preview of / });
	const promptPreview = (page: Page) => page.getByRole("group", { name: "Preview of the question", exact: true });
	const optionPreview = (page: Page, number: number) => page.getByRole("group", { name: `Preview of option ${number}`, exact: true });

	/** A preview is labelled, but it is not a tab stop and is not announced as the author types. */
	async function expectQuietPreview(preview: Locator) {
		await expect(preview).toBeVisible();
		await expect(preview).not.toHaveAttribute("tabindex");
		await expect(preview).not.toHaveAttribute("aria-live");
	}

	const outerHtml = (locator: Locator) => locator.evaluate((element) => element.outerHTML);

	test("typing maths and code shows them rendered below each field, as the student will see them, and they save", async ({ alice }, testInfo) => {
		const { page } = alice;
		const violations = await watchContentSecurityPolicy(page);
		const title = uniqueTitle(testInfo, "Rich text editor");
		const collection = await alice.createCollection(title);

		await page.goto(`/collections/${collection.id}`);
		await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
		// With more than one question type, Add a question opens a menu of them.
		await page.getByRole("button", { name: "Add a question" }).click();
		await page.getByRole("link", { name: "Multiple choice", exact: true }).click();
		await expect(page.getByRole("heading", { level: 1, name: "New multiple-choice question" })).toBeVisible();
		await expect(optionField(page, 2)).toBeVisible();
		await expect(anyPreview(page), "an empty question has no preview").toHaveCount(0);

		// The prompt's preview: inline and display maths, and the highlighted Python block.
		await promptField(page).fill(EDITOR_PROMPT);
		await expectRenderedPrompt(promptPreview(page));
		await expectQuietPreview(promptPreview(page));
		await expect(promptPreview(page).locator(".katex math").first()).toHaveAttribute("aria-label", /.+/, HIGHLIGHT);

		// Each option's preview renders inline, and follows the author's typing.
		await optionField(page, 1).fill(ROOT_OPTION);
		await expect(optionPreview(page, 1).locator(".katex")).toBeVisible();
		await expect(optionPreview(page, 1).locator(".katex-display")).toHaveCount(0);
		await expect(optionPreview(page, 1).locator(".katex math")).toHaveAttribute("aria-label", rootName, HIGHLIGHT);
		await expect(optionPreview(page, 1)).not.toContainText(ROOT_OPTION);
		await expectQuietPreview(optionPreview(page, 1));
		await expect(optionPreview(page, 2), "the empty option has no preview yet").toHaveCount(0);
		await optionField(page, 2).pressSequentially(CODE_OPTION);
		await expectRenderedOptions(optionPreview(page, 2));
		await expectQuietPreview(optionPreview(page, 2));

		await expectCleanPage(page, violations, "the editor with its previews");
		await page.emulateMedia({ colorScheme: "dark" });
		await expectCleanPage(page, violations, "the dark editor with its previews");
		await page.emulateMedia({ colorScheme: "light" });

		const previewCode = await outerHtml(codeBox(promptPreview(page)).locator("pre.shiki"));
		const previewEquation = await outerHtml(equationBox(promptPreview(page)).locator(".katex-display"));
		const previewRoot = await outerHtml(optionPreview(page, 1).locator(".katex"));

		await page.getByRole("button", { name: "Add question" }).click();
		await expect(page).toHaveURL((url) => url.pathname === `/collections/${collection.id}`);
		await expect(page.getByRole("status")).toHaveText("Question 1 added.");

		// The list renders the saved text exactly as the preview did.
		const listed = page.getByRole("listitem").filter({ hasText: PROMPT_WORDS });
		await expectRenderedPrompt(listed);
		const options = listed.getByRole("list", { name: "Options" });
		await expectRenderedOptions(options);
		await expectCleanPage(page, violations, "the question list after saving");
		expect(await outerHtml(codeBox(listed).locator("pre.shiki")), "the code as previewed").toBe(previewCode);
		expect(await outerHtml(equationBox(listed).locator(".katex-display")), "the equation as previewed").toBe(previewEquation);
		expect(await outerHtml(options.locator(".katex")), "the option's maths as previewed").toBe(previewRoot);

		// What is stored is the source as typed, never the rendering.
		const response = await alice.request.get(`/api/collections/${collection.id}/questions`);
		expect(response.status(), await response.text()).toBe(200);
		const { questions } = await response.json() as { questions: Array<{ prompt: string, content: { options: Array<{ text: string }> } }> };
		expect(questions).toHaveLength(1);
		expect(questions[0].prompt).toBe(EDITOR_PROMPT);
		expect(questions[0].content.options.map((option) => option.text)).toEqual([ROOT_OPTION, CODE_OPTION]);
	});

	test("an existing question's previews show rendered as soon as its editor opens", async ({ alice }, testInfo) => {
		const { page } = alice;
		const violations = await watchContentSecurityPolicy(page);
		const collection = await alice.createCollection(uniqueTitle(testInfo, "Rich text editor edit"));
		const question = await alice.createQuestion(collection.id, richQuestion());

		await page.goto(`/collections/${collection.id}/questions/${question.id}`);
		await expect(page.getByRole("heading", { level: 1, name: "Edit question 1" })).toBeVisible();
		await expectRenderedPrompt(promptPreview(page));
		await expect(optionPreview(page, 1).locator(".katex math")).toHaveAttribute("aria-label", fractionName, HIGHLIGHT);
		await expectRenderedOptions(optionPreview(page, 2));
		await expect(optionPreview(page, 3)).toHaveText(NEITHER);
		await expectCleanPage(page, violations, "the editor of a saved question");
	});
});
