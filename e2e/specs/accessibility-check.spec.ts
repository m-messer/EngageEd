import { expectAccessible, test } from "../fixtures.js";

/**
 * expectAccessible checks the page as it settles, not mid-transition: a
 * Vuetify message or dialog fading in has too little contrast for axe until
 * it has finished, which made the suite fail on slower machines. These pages
 * are local, so they need no stack.
 */

/** A whole page around the given body, so only what a test is about can fail. */
function localPage(title: string, body: string): string {
	return `<!doctype html><html lang="en"><head><title>${title}</title></head><body>${body}</body></html>`;
}

test("expectAccessible waits for text that is fading in", async ({ page }) => {
	await page.setContent(
		localPage(
			"Fading in",
			`
		<main>
			<h1>Fading in</h1>
			<p id="message" style="color: #000; opacity: 0.1; transition: opacity 1.5s linear">You must enter a title.</p>
		</main>
		<script>
			requestAnimationFrame(() => requestAnimationFrame(() => {
				document.getElementById("message").style.opacity = "1";
			}));
		</script>
	`,
		),
	);
	await expectAccessible(page);
});

test("expectAccessible waits for a Vue transition's active class to go", async ({ page }) => {
	// Vue puts the active class on a frame before the CSS transition starts, so
	// for that frame nothing is animating yet.
	await page.setContent(
		localPage(
			"Entering",
			`
		<main>
			<h1>Entering</h1>
			<p id="message" class="slide-y-transition-enter-active" style="color: #000; opacity: 0.1">You must enter a title.</p>
		</main>
		<script>
			setTimeout(() => {
				const message = document.getElementById("message");
				message.classList.remove("slide-y-transition-enter-active");
				message.style.opacity = "1";
			}, 1000);
		</script>
	`,
		),
	);
	await expectAccessible(page);
});

test("expectAccessible does not wait for an animation that never ends", async ({ page }) => {
	await page.setContent(
		localPage(
			"Loading",
			`
		<style>@keyframes spin { to { transform: rotate(360deg); } }</style>
		<main>
			<h1>Loading</h1>
			<div role="progressbar" aria-label="Loading" style="width: 2rem; height: 2rem; animation: spin 1s linear infinite"></div>
		</main>
	`,
		),
	);
	await expectAccessible(page);
});
