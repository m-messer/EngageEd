import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { installedPluginsResponseSchema, joinPath, pluginFilePath, type InstalledPlugin } from "@engageed/shared";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { PLUGIN_KEY_FILE, PLUGIN_KEY_ID, REPOSITORY_ROOT } from "../env.js";
import { expect, expectAccessible, mcq, type SignedIn, test, uniqueTitle } from "../fixtures.js";
import { apiEnvironment, containerStarts, pluginsCommand, run } from "../support/compose.js";
import { SAMPLE_PLUGIN_ID, trustedKeyEntry, trustsKeyForSample } from "../support/pluginKey.js";

// F15 "install plugins live", slice web, criteria B1 to B6 end to end
// against the real stack. The sample plugin in examples/plugins/rating, a
// rating on a Vuetify slider, which the app itself never uses, is built and
// signed here with a key made outside the repository, then installed while
// Alice has her collection page open and a student, on a phone in a browser
// context of their own, is already in her session. Nothing reloads and no
// container restarts:
//
// - B5: with nothing installed, neither page fetches anything from
//   /plugin-host/ or /plugins/.
// - B1: Alice's open "Add a question" menu did not offer the rating type;
//   its next opening does, and she adds a rating question through it.
// - B2, B3: the student sees the rating question on the phone they joined
//   on, its slider styled by the host stylesheet, and answers by tapping the
//   slider's lowest end; Alice's results count it. No page reports a
//   Content-Security-Policy violation.
// - B4: a page whose copy of the plugin's module fails to load still lists
//   and offers every other type, and says the rating question could not be
//   loaded.
// - B6: every page reached passes axe.
//
// It runs in a project of its own, after every other spec, as an install
// changes what every open page is offered. It removes the plugin again at
// the end, so the stack is left with nothing installed.

const PHONE = { width: 360, height: 740 };
const SENT = "Answer sent. You can change it until the question closes.";
const MCQ_PROMPT = "Which planet is largest?";
const RATING_PROMPT = "How sure are you of your answer?";
/** The worker tallies answers in batches: give a count time to arrive. */
const TALLY = { timeout: 20_000 };
/** The services whose containers must not restart. */
const SERVICES = ["api", "worker", "web"];

const nameField = (page: Page) => page.getByRole("textbox", { name: "Your name" });
const youreIn = (page: Page, name: string) => page.getByRole("heading", { level: 1, name: `You’re in as ${name}` });
const addQuestion = (page: Page) => page.getByRole("button", { name: "Add a question" });
const typeChoice = (page: Page, label: string) => page.getByRole("list", { name: "Question types" }).getByRole("link", { name: label });
const resultsRegion = (page: Page) => page.getByRole("region", { name: /results/i });

/** True when the page scrolls sideways at its current width. */
const scrollsSideways = (page: Page) => page.evaluate<boolean>("document.documentElement.scrollWidth > window.innerWidth");

/** A student's phone: a browser context of its own, never signed in, with a touch screen. */
async function phone(browser: Browser): Promise<BrowserContext> {
	return browser.newContext({ viewport: PHONE, hasTouch: true, isMobile: true });
}

/** What a page fetched, by path, and what it reported going wrong, from now on. */
function watch(page: Page) {
	const fetched: string[] = [];
	const policyViolations: string[] = [];
	const uncaught: string[] = [];
	page.on("request", (request) => fetched.push(new URL(request.url()).pathname));
	page.on("console", (message) => {
		if (message.text().includes("Content Security Policy")) {
			policyViolations.push(message.text());
		}
	});
	page.on("pageerror", (error) => uncaught.push(error.message));
	return {
		fetched,
		policyViolations,
		uncaught,
		/** The paths fetched under /plugin-host/ or /plugins/. */
		pluginFiles: () => fetched.filter((path) => path.startsWith("/plugin-host/") || path.startsWith("/plugins/")),
	};
}

/** The installed plugins, as any page reads them. */
async function installedPlugins(instructor: SignedIn): Promise<InstalledPlugin[]> {
	const response = await instructor.request.get("/api/plugins");
	expect(response.status(), await response.text()).toBe(200);
	return installedPluginsResponseSchema.parse(await response.json()).plugins;
}

/** Fails the test, saying what to set, unless the stack trusts the key the spec signs with. */
function expectStackTrustsTheKey(): void {
	expect(
		PLUGIN_KEY_FILE,
		"E2E_PLUGIN_KEY_FILE names the private key file engageed-plugin keygen wrote, whose public key the stack trusts (see e2e/README.md)",
	).not.toBe("");
	const trusted = apiEnvironment("PLUGIN_TRUSTED_KEYS");
	expect(trusted.status, `reading the api service's PLUGIN_TRUSTED_KEYS: ${trusted.stderr}`).toBe(0);
	expect(
		trustsKeyForSample(trusted.stdout.trim(), PLUGIN_KEY_ID, PLUGIN_KEY_FILE),
		`the stack's PLUGIN_TRUSTED_KEYS lists ${trustedKeyEntry(PLUGIN_KEY_ID, PLUGIN_KEY_FILE)}`,
	).toBe(true);
}

/** Disables and removes the sample plugin if it is installed, so the stack has nothing of it. */
function removeSample(): void {
	const listed = pluginsCommand(["list"]);
	expect(listed.status, `plugins list: ${listed.stderr}`).toBe(0);
	const line = listed.stdout.split("\n").find((candidate) => candidate.startsWith(`${SAMPLE_PLUGIN_ID} `));
	if (line === undefined) {
		return;
	}
	if (line.endsWith(" enabled")) {
		const disabled = pluginsCommand(["disable", SAMPLE_PLUGIN_ID]);
		expect(disabled.status, `plugins disable: ${disabled.stderr}`).toBe(0);
	}
	const removed = pluginsCommand(["remove", SAMPLE_PLUGIN_ID]);
	expect(removed.status, `plugins remove: ${removed.stderr}`).toBe(0);
}

/** Builds and signs the sample plugin with the spec's key, as its publisher would, and gives the archive's bytes. */
function buildSample(): Buffer {
	const folder = mkdtempSync(join(tmpdir(), "engageed-e2e-plugin-"));
	try {
		const archive = join(folder, "rating.tgz");
		const built = run(process.execPath, [
			resolve(REPOSITORY_ROOT, "packages/plugin-archive/bin/engageed-plugin.js"),
			"build",
			resolve(REPOSITORY_ROOT, "examples/plugins/rating"),
			"--out",
			archive,
			"--key-id",
			PLUGIN_KEY_ID,
			"--key-file",
			PLUGIN_KEY_FILE,
		]);
		expect(built.status, `engageed-plugin build: ${built.stderr}`).toBe(0);
		return readFileSync(archive);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

test("a plugin installed while EngageEd runs reaches an open instructor's page and a joined student's phone, with no reload or restart", async ({ alice, browser }, testInfo) => {
	// A build, an install and two people: far longer than the default 30 seconds.
	test.setTimeout(300_000);
	const { page } = alice;

	expectStackTrustsTheKey();
	removeSample();
	expect(await installedPlugins(alice), "nothing is installed when the spec starts").toEqual([]);
	const archive = buildSample();
	const startedBefore = containerStarts(SERVICES);
	expect(Object.keys(startedBefore).length, "the api, worker and web containers are running").toBeGreaterThanOrEqual(SERVICES.length);

	const title = uniqueTitle(testInfo, "Live install");
	const collection = await alice.createCollection(title);
	await alice.createQuestion(collection.id, mcq(MCQ_PROMPT, ["Jupiter", "Mars"]));
	const session = await alice.startSession(collection.id);

	const instructor = watch(page);
	const context = await phone(browser);
	try {
		// B5: Alice's collection page, with nothing installed, fetches nothing of plugins.
		await page.goto(`/collections/${collection.id}`);
		await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
		await expect(page.getByText(MCQ_PROMPT)).toBeVisible();
		await addQuestion(page).click();
		await expect(typeChoice(page, "Multiple choice")).toBeVisible();
		await expect(typeChoice(page, "Rating")).toHaveCount(0);
		await expectAccessible(page);
		await page.keyboard.press("Escape");
		await expect(typeChoice(page, "Multiple choice")).toBeHidden();
		expect(instructor.pluginFiles(), "files fetched for plugins with nothing installed").toEqual([]);

		// The student joins on their phone before the install, and waits.
		const student = await context.newPage();
		const studentWatch = watch(student);
		await student.goto(joinPath(session.joinCode));
		await nameField(student).fill("Sam Student");
		await nameField(student).press("Enter");
		await expect(youreIn(student, "Sam Student")).toBeVisible();
		expect(await scrollsSideways(student), "the waiting view fits 360px").toBe(false);
		await expectAccessible(student);
		expect(studentWatch.pluginFiles(), "files fetched for plugins with nothing installed").toEqual([]);

		// The operator installs the sample plugin, as ADR-016 has it, while both pages stay open.
		const installed = pluginsCommand(["install", "-"], archive);
		expect(installed.status, `plugins install: ${installed.stderr}`).toBe(0);
		expect(installed.stdout).toContain(`Installed ${SAMPLE_PLUGIN_ID}`);
		const rating = (await installedPlugins(alice)).find((plugin) => plugin.id === SAMPLE_PLUGIN_ID);
		expect(rating, "the sample is listed once installed").toBeDefined();
		if (rating === undefined) {
			return;
		}
		expect(rating.stylesheet, "the sample has a web.css of its own").toBe(true);

		// B1: the menu's next opening offers the new type, with no reload.
		await addQuestion(page).click();
		await expect(typeChoice(page, "Rating")).toBeVisible();
		await expectAccessible(page);
		await typeChoice(page, "Rating").click();
		await expect(page.getByRole("heading", { level: 1, name: "New rating question" })).toBeVisible();
		await expect(page.getByRole("textbox", { name: "Minimum", exact: true })).toHaveValue("1");
		await expectAccessible(page);
		await page.getByRole("textbox", { name: "Question", exact: true }).fill(RATING_PROMPT);
		await page.getByRole("button", { name: "Add question" }).click();
		await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
		await expect(page.getByText(RATING_PROMPT)).toBeVisible();
		await expectAccessible(page);
		expect(instructor.fetched, "the host stylesheet, before the plugin's code").toContain("/plugin-host/vuetify-components.css");
		expect(instructor.fetched).toContain(pluginFilePath(rating, "web.mjs"));

		// B2: Alice opens the rating question, and it reaches the phone that joined before the install.
		await page.goto(`/sessions/${session.id}`);
		await expect(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
		await page.getByRole("button", { name: "Open question 2" }).click();
		await expect(page.getByRole("button", { name: "Close question" })).toBeVisible();
		await expectAccessible(page);

		await expect(student.getByRole("heading", { level: 1, name: "Question" })).toBeVisible();
		await expect(student.getByText(RATING_PROMPT)).toBeVisible();
		const slider = student.getByRole("slider");
		await expect(slider).toBeVisible();
		await expect(student.getByText("This question can’t be shown here.")).toHaveCount(0);

		// B3: the slider is styled by the host stylesheet, which the app's own styles never carry.
		await expect(slider).toHaveCSS("position", "absolute");
		expect(studentWatch.fetched).toContain("/plugin-host/vuetify-components.css");
		expect(studentWatch.fetched).toContain(pluginFilePath(rating, "web.css"));
		expect(studentWatch.fetched).toContain(pluginFilePath(rating, "web.mjs"));
		expect(await scrollsSideways(student), "the rating question fits 360px").toBe(false);
		await expectAccessible(student);

		// The slider rests on its lowest value; a tap there chooses it, then the student sends it.
		await slider.tap();
		await expect(student.getByText("Your rating: 1")).toBeVisible();
		await student.getByRole("button", { name: "Send answer" }).tap();
		await expect(student.getByText(SENT)).toBeVisible();
		await expectAccessible(student);

		await expect(resultsRegion(page)).toContainText("1 response", TALLY);
		await expectAccessible(page);

		// B4: a page whose copy of the plugin's module fails still shows every other type.
		const broken = await page.context().newPage();
		const brokenWatch = watch(broken);
		try {
			await broken.route(
				(url) => url.pathname.startsWith(`/plugins/${SAMPLE_PLUGIN_ID}/`) && url.pathname.endsWith("/web.mjs"),
				(route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "throw new Error(\"This plugin fails on purpose.\");\n" }),
			);
			await broken.goto(`/collections/${collection.id}`);
			await expect(broken.getByRole("heading", { level: 1, name: title })).toBeVisible();
			await expect(broken.getByText("Jupiter")).toBeVisible();
			await expect(broken.getByText("could not be loaded").first()).toBeVisible();
			await addQuestion(broken).click();
			await expect(typeChoice(broken, "Multiple choice")).toBeVisible();
			await expectAccessible(broken);
			await broken.keyboard.press("Escape");
			expect(brokenWatch.uncaught, "nothing reached the page as an uncaught error").toEqual([]);
		} finally {
			await broken.close();
		}

		for (const [who, watched] of [["Alice's page", instructor], ["the student's page", studentWatch], ["the failing page", brokenWatch]] as const) {
			expect(watched.policyViolations, `${who} reports no Content-Security-Policy violation`).toEqual([]);
		}
		expect(instructor.uncaught, "Alice's page").toEqual([]);
		expect(studentWatch.uncaught, "the student's page").toEqual([]);

		// Nothing restarted.
		expect(containerStarts(SERVICES)).toEqual(startedBefore);
	} finally {
		await context.close();
		// The question on screen keeps the plugin from being removed, so end the session first.
		await alice.request.post(`/api/sessions/${session.id}/end`, { data: {} });
		removeSample();
	}
});
