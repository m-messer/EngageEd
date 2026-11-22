# ADR-005: KaTeX + Shiki for content

Status: Accepted (2026-11-16), amended 2026-11-22 (F9)

## Decision

Question text is Markdown. Inline `$…$` and display maths render with KaTeX, and fenced code highlights with Shiki.

**Where it renders.** In the browser only. The API and the database keep the text exactly as the instructor typed it, and the worker never renders it. One web component, `RichText`, renders question text everywhere it appears: the question list, the editor's live preview, the session page, the results view and the student's phone. It is the only place in the web app that sets HTML from a string (`v-html`).

**What is allowed.**

- A prompt is full Markdown: paragraphs, lists, emphasis, links, inline and display maths, and fenced code.
- An MCQ option is inline Markdown only (emphasis, inline code, inline maths), because it is the label of a radio or checkbox and must stay one line of content on a 360px phone. Display maths in an option renders inline.
- A single line break stays a line break (markdown-it's `breaks: true`), as in the plain prompts written before F9; a blank line starts a new paragraph. A Markdown heading renders as bold text, because a prompt sits under the page's own headings.
- Raw HTML in the text is not HTML: markdown-it runs with `html: false`, so a typed tag shows as text. The rendered HTML then goes through DOMPurify all the same, as a second line of defence.
- Links keep only `http:`, `https:` and `mailto:` targets and open in a new tab with `rel="noopener noreferrer"`. Images are not rendered; their alt text shows instead.

**KaTeX** runs with `throwOnError: false`, so a bad expression shows its source marked as an error and the rest of the question still renders; `trust: false`, so `\href`, `\url` and `\includegraphics` cannot produce links or requests; and limits on size and macro expansion, so a pathological expression cannot freeze a phone. It outputs HTML and MathML, so screen readers can read the maths.

**Shiki** highlights a fixed teaching set of languages: Python, JavaScript, TypeScript, Java, C, C++, C#, SQL, HTML, CSS, JSON, Bash, R and MATLAB. Any other language, or none, is a plain monospace block. It uses Shiki's fine-grained bundle and its JavaScript regular-expression engine, loaded lazily in its own chunks. The default engine is WebAssembly, which the Content-Security-Policy would have to allow with `'wasm-unsafe-eval'`; the JavaScript engine needs no change to it. Code first renders as plain text and gains its colours when the highlighter has loaded. It has a light and a dark theme that follow the device, like the rest of the app, and both meet AA contrast.

**Students' own text.** So far students type only their display name. It is never Markdown and never goes through `RichText`: it is shown as plain text everywhere. Text students type in later features stays plain unless a decision record says otherwise.

## Why

LaTeX.js renders whole documents. Questions need fast inline maths that look the same in the editor, on the projector and on a phone.

Rendering in the browser keeps the stored text editable as written and keeps the API and the worker free of rendering code. Turning raw HTML off, rather than sanitising an allowed subset, leaves nothing for an author to smuggle in and much less to test. A fixed language list keeps the bundle small and predictable.

## Alternatives

- LaTeX.js, from the original stack notes. Replaced by this decision.
- Rendering on the server and storing HTML. Rejected: the editor would still need the same renderer for its preview, and stored HTML would need sanitising again whenever the rules change.
- Allowing a sanitised subset of raw HTML (`sub`, `sup`, `details`, ...). Rejected for now: more to review for little gain, since Markdown and KaTeX cover what questions need.
- Every Shiki language, loaded on demand. Rejected: a much larger build for languages a course rarely uses.
