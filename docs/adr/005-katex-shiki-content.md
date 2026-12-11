# ADR-005: KaTeX + Shiki for content

Status: Accepted (2026-11-16), amended 2026-11-22 (F9), 2026-11-27 (F12) and 2026-12-10 (F13)

## Decision

Question text is Markdown. Inline `$…$` and display maths render with KaTeX, and fenced code highlights with Shiki.

**Where it renders.** In the browser only. The API and the database keep the text exactly as the instructor typed it, and the worker never renders it. One web component, `RichText`, renders question text everywhere it appears: the question list, the editor's live preview, the session page, the results view and the student's phone. It and `MathsLatex` (below) are the only places in the web app that set HTML from a string (`v-html`).

**What is allowed.**

- A prompt is full Markdown: paragraphs, lists, emphasis, links, inline and display maths, and fenced code. markdown-it's defaults also give it blockquotes, horizontal rules, tables, strikethrough and indented code, and a display equation, a code block or a table scrolls sideways in its own box rather than widening a phone's page.
- An MCQ option is inline Markdown only (emphasis, inline code, inline maths), because it is the label of a radio or checkbox and must stay one line of content on a 360px phone. Display maths in an option renders inline.
- A single line break stays a line break (markdown-it's `breaks: true`), as in the plain prompts written before F9; a blank line starts a new paragraph. A Markdown heading renders as bold text, because a prompt sits under the page's own headings.
- Raw HTML in the text is not HTML: markdown-it runs with `html: false`, so a typed tag shows as text. The rendered HTML then goes through DOMPurify all the same, as a second line of defence.
- Links keep only `http:`, `https:` and `mailto:` targets and open in a new tab with `rel="noopener noreferrer"`. Images are not rendered; their alt text shows instead.

**KaTeX** runs with `throwOnError: false`, so a bad expression shows its source marked as an error and the rest of the question still renders; `trust: false`, so `\href`, `\url` and `\includegraphics` cannot produce links or requests; and limits on size and macro expansion, so a pathological expression cannot freeze a phone. It outputs HTML and MathML.

**Spoken maths.** Browsers turn MathML into flat text when they name a control: an option that is `$\frac12$` becomes "1 2", and axe finds no name at all. So each rendered `<math>` gets an `aria-label` with its spoken English ("one half") from Speech Rule Engine (Apache-2.0, the engine MathJax uses), in its ClearSpeak style. Like Shiki it loads lazily, only when a question has maths, and its English rule files are bundled and handed to it through its custom loader, so it never fetches from a CDN and needs no change to the Content-Security-Policy. Until it has loaded the maths has no label, as with code before highlighting. In screen readers that can navigate MathML the spoken label takes precedence over that navigation, which we accept because a control's name needs the speech.

**Shiki** highlights a fixed teaching set of languages: Python, JavaScript, TypeScript, Java, C, C++, C#, SQL, HTML, CSS, JSON, Bash, R and MATLAB. Any other language, or none, is a plain monospace block. It uses Shiki's fine-grained bundle and its JavaScript regular-expression engine, loaded lazily in its own chunks. The default engine is WebAssembly, which the Content-Security-Policy would have to allow with `'wasm-unsafe-eval'`; the JavaScript engine needs no change to it. Code first renders as plain text and gains its colours when the highlighter has loaded. It has a light and a dark theme that follow the device, like the rest of the app, and both meet AA contrast.

**Students' own text.** Students type their display name, which is never Markdown and never goes through `RichText`: it is shown as plain text everywhere. Text students type in later features stays plain unless a decision record says otherwise.

**Maths answers (F12).** Students answer maths questions with MathLive's `<math-field>` (MIT, version 0.111.1 or later, which fixes its known cross-site scripting issues), which renders the maths as they type. Beneath it, the question's checker reads the answer back before it is sent (ADR-014), shown through `MathsLatex` like any other maths. It loads lazily, only on a page with a maths question, uses its self-hosted fonts and has its sounds off, so it needs no change to the Content-Security-Policy. It sends LaTeX.

That LaTeX, and the accepted and teacher answers instructors enter with the same input, is maths, not Markdown: it never goes through `RichText` or markdown-it. It renders only through `MathsLatex` (`apps/web/src/components/MathsLatex.vue`), which hands the whole string to KaTeX as one expression with the options above (`throwOnError: false`, `trust: false`, the same limits), passes the HTML through DOMPurify, and labels the `<math>` with its spoken English from Speech Rule Engine. It is the second component allowed `v-html`. The results view on the projector and the student's feedback show maths through it.

## Why

LaTeX.js renders whole documents. Questions need fast inline maths that look the same in the editor, on the projector and on a phone.

Rendering in the browser keeps the stored text editable as written and keeps the API and the worker free of rendering code. Turning raw HTML off, rather than sanitising an allowed subset, leaves nothing for an author to smuggle in and much less to test. A fixed language list keeps the bundle small and predictable.

A student's maths is untrusted and shown to the whole room. Rendering it as one KaTeX expression, never as Markdown, means a `$`, a `*` or a bracket in it cannot start a link, a list or a second expression; with trust off it cannot make a link or a request either. One component for it keeps that rule in one place to test.

## Alternatives

- LaTeX.js, from the original stack notes. Replaced by this decision.
- Rendering on the server and storing HTML. Rejected: the editor would still need the same renderer for its preview, and stored HTML would need sanitising again whenever the rules change.
- Allowing a sanitised subset of raw HTML (`sub`, `sup`, `details`, ...). Rejected for now: more to review for little gain, since Markdown and KaTeX cover what questions need.
- Every Shiki language, loaded on demand. Rejected: a much larger build for languages a course rarely uses.
