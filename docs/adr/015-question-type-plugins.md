# ADR-015: Question types are plugins on a frozen contract

Status: Accepted (2026-12-11). Amended by ADR-016 (2026-12-26), which installs plugins live, by a note on 2026-12-30 (F18a), which loads bundled plugins' web parts on demand, by a note on 2027-01-01 (F18), which adds audience questions to the contract (1.1.0), and by a note on 2027-01-01 (F19), which adds contract 1.2.0's results flag and props.

## Decision

Every question type is a plugin. Until F14 a type's code sat in its own files, but adding one meant editing about a dozen places in five packages: six discriminated unions, the summariser and feedbacker maps in `@engageed/shared`, the API's `questionTypes`, the web app's `BUILT_IN`, the worker's `checkedTypes`, the closed `CheckedQuestionType` with its settings, three hand-built checker facades, per-type configuration and the Containerfiles. F14 freezes version 1 of the plugin contract so that a type is one package and one line in one list, and so that the same package can later be installed into a running EngageEd, as a Moodle site admin installs a plugin, without a restart (F15) and, after that, from a catalogue of plugins.

**The SDK.** `@engageed/plugin-sdk` (`packages/plugin-sdk`) is the only package a plugin imports. It is versioned semantically from `PLUGIN_API_VERSION` 1.0.0: a minor version only adds, a major version may break a plugin. The contract itself has three entry points: `.` for what runs everywhere, with the manifest, the shared part, the registry and the shared helpers a plugin builds its schemas from (the base shapes, the text helpers, the stored checks and answer groups, `MAX_ANSWER_GROUPS` and `PREVIEW_LATEX_MAX_LENGTH`); `./server` for the API and the worker, with the server and checker parts and the checker contract; and `./web` for the browser. Two more belong to the SDK's published surface and are versioned with it: `./maths`, the host's maths kit that the maths types share, and `./testing`, the fixtures a plugin's tests use and core's checker facade, to put a plugin's checker behind it as core does. Whatever a plugin needs of core comes through these entries, re-exported rather than copied, so a plugin never imports `@engageed/shared` or `@engageed/checkers` itself. That matters most for the checker contract: `./server` re-exports `Checker`, `CheckRequest`, `CheckResult`, `PreviewResult` and the checker errors (`CheckerTimeoutError`, `CheckerUnavailableError`, `CheckerRejectedError`) as core's own, and since the SDK is left out of a plugin's bundle (see The archive), a plugin's `CheckerRejectedError` is the very class the facade, the worker and the API test with `instanceof`.

**The manifest.** Every plugin has one (`pluginManifestSchema`): `id`, `name`, `version`, `requires`, `publisher`, `licence`, optional `homepage` and `support`, and `maturity` (`alpha`, `beta` or `stable`).

- `id` is a reverse domain name its publisher controls, in lower case, with at least three labels (`uk.ac.kcl.essay`). Two publishers then never collide. The first-party plugins use `io.github.m-messer.engageed.<type>`. That namespace is provisional: it must be settled before EngageEd is first deployed or F15 introduces signed archives and a catalogue, since an id is stored with every question and cannot change once installs and the catalogue refer to it.
- `version` is the plugin's own semantic version.
- `requires` is a semantic version range of the plugin contract (`^1.0.0`). Core refuses a plugin whose range does not include its `PLUGIN_API_VERSION`.
- `licence` is an SPDX expression. A plugin's code runs inside EngageEd, in the API's process and on students' phones, so it must be compatible with AGPL-3.0-or-later, as a Moodle plugin must be GPL. A checker's backend runs as a separate program over HTTP (ADR-012) and may be under any licence.

**The question type.** A plugin provides one question type, stored in `questions.type` and `question_versions.type`. The type is the plugin's id, for the bundled plugins too, and the registry refuses any other. Questions were stored as `mcq`, `mathsExpression` and `stack` before plugins existed; nothing was deployed then, so there is no migration and no short name is read. A development database that holds them is recreated.

**The parts.** A plugin is its manifest, its type and up to four parts. Every part is data and pure functions over data: a plugin gets no database, Valkey, request, socket or configuration access. Ownership, participant tokens, question versions and the session's state stay in core, and a plugin's server code stays small enough to review and, later, to run in a sandbox.

- **Shared** (`SharedPart`), everywhere:
  - six zod schemas, each holding only the type's own part: the stored `content`, the `contentInput` an instructor sends, the `studentContent` a student sees, the `answer` without its `type`, the `results` without `type` and the fields every result has, and the `feedback` without `type`, the verdict and the explanation. Core puts each beside the fields it owns, from the envelopes in `@engageed/shared` (`questionEnvelopeSchema` and the others), so the wire stays as it is;
  - `summarise` and `feedbackFor`, pure, as the summarisers and feedbackers already are (ADR-009, ADR-011, ADR-013);
  - `contentVersion`, from 1, with `upgrades` from each earlier version to the next.
- **Server** (`ServerPart`), in the API and the worker: `toStoredContent`, `toStudentContent` and `validateAnswer`, as the API's type modules had them, and an optional `acceptAnswer`, reserved for "accept this answer live" (Stage 5) and never called in version 1.
- **Checker** (`CheckedPart`), optional: a type with it is a checked type (ADR-012), so the list of checked types is the plugins that have this part. It brings `createChecker`, the adapter behind EngageEd's `Checker` interface, and `referencesToCheck`, `previewSettings` and `toCheckRequest`, which moves in from the worker's `checkedTypes`. Its configuration comes from the environment: core reads every `CHECKER_<envName>_<KEY>` variable once, in the app's `config.ts`, and hands the plugin the keys and values to parse with its own `options` schema. The first-party names keep today's variables (`CHECKER_MATHS_EXPRESSION_URL`, `_TRANSPORT`, `_PREVIEW_URL`, `_PREVIEW_TRANSPORT`, `CHECKER_STACK_URL`). The registry refuses an `envName` that would read another checker's variables (the same name, or one that is another followed by an underscore, as `SHORT` and `SHORT_EXTRA`) or one of the checker variables core and the compose stack keep for themselves (`RESERVED_CHECKER_VARIABLES` in `./server`, such as `CHECKER_TIMEOUT_MS`). `createChecker` is told whether core wants a checker for checks or for previews (ADR-014), so an install can send previews to a pool of their own.
- **Web** (`WebPart`), in the browser: the label and noun, the draft functions, the optional empty answer and "checker unavailable" message, and two loaders: `loadStudentComponents()`, which fetches the answer and feedback components a student's page shows (`StudentComponents`), and `loadInstructorComponents()`, which fetches the editor, summary and results components of the instructor's pages (`InstructorComponents`). The browser calls each at most once per page.

**The checker contract, opened.** Version 1 of the checker contract was LaTeX only. A request's references and response, a check's read-back, a preview's read-back and an answer group were all LaTeX by name. In contract version 1 they are the plugin's own: `CheckRequest` carries the type's payload (a string, LaTeX for the maths types), `CheckResult.responseLatex` becomes `canonical`, the answer as the backend read it back in the type's own notation, `PreviewResult.latex` becomes `reading`, and `answer_groups.latex` becomes `canonical`. `@engageed/checkers` keeps the facade, the errors and the fakes, and no longer imports any type's schema; each adapter moves into its plugin.

The column's rename is migration 0008, a plain rename with no copy kept under the old name, so it is not safe for a rolling deploy. Code from before it still names `answer_groups.latex`: from the moment the migration runs, every grouping and results job an old worker takes fails, and an old API replica's results reads fail, until each is replaced. The compose stack is not affected: its one-shot `migrate` service runs before the new API and worker start, and `up --build` replaces every container. A deployment that rolls replicas one at a time, such as the Helm chart (ADR-006), must stop the old workers before the migration runs and start the new ones after it, and should replace the API replicas promptly; jobs queued meanwhile wait in Valkey and run once the new workers start.

**The registry.** Core builds every per-type lookup from one configured list, `PLUGINS` in `@engageed/plugins` (`packages/plugins`), with `createQuestionRegistry`. That one call checks every plugin and throws `PluginRegistryError`, naming the plugin, when:

- its manifest does not parse;
- its `requires` does not include `PLUGIN_API_VERSION`;
- its type is another plugin's, or is not its id;
- its `upgrades` miss a step below its `contentVersion`;
- its parts do not fit, such as a checker part without its configuration.

The API and the worker build their registry in `src/index.ts` before opening any connection, so a malformed plugin stops the process with its name. They build it with `createServerRegistry` from `./server`, which also refuses a plugin with no server part of its own: the shared registry cannot know it is on the server. The web app builds its registry the same way with `createWebRegistry` from `./web`, which refuses a plugin with no web part of its own, so the app fails to start, naming the plugin. The registry is an immutable snapshot: everything outside a plugin that depends on a question's type asks it, never a module constant. Installing a plugin later (F15) builds a new snapshot and swaps it in, while requests already running finish on the old one.

**Unavailable types.** A question stored under a type no installed plugin provides is unavailable, not an error. The registry answers `unavailable` for it, never throwing.

- The instructor's list shows it with "This question type isn't installed", read-only.
- Opening it in a session, its student view and its preview are refused with a 409 and a sentence of our own.
- The worker skips its jobs with a log line.
- The student's page says the question cannot be shown.

None of these is a 500.

**Content versions.** `questions` and `question_versions` gain `content_version`, 1 for everything stored before. A write stores the plugin's `contentVersion`. A read runs the plugin's upgrade steps from the stored version to the current one before parsing, and never writes the result back, since a stored version is immutable (ADR-010).

**The browser.** The web registry is built from the same list's web entries. A type's components are fetched by its loaders, so a page carries only the types it shows and only the components its role uses. A joined student's page preloads every installed type's student components, through `loadStudentComponents()`, right after they join, so nothing is fetched while a question opens in a crowded lecture hall, and it never fetches an editor, a summary or a results view. An instructor's pages call `loadInstructorComponents()` when a type first shows. Plugin components import nothing of the app's. What they need comes from the `HostKit` the app provides (`HOST_KIT`): `RichText`, `RichTextPreview`, `MathsLatex`, `MathInput`, `MathsAnswer`, `MathsAnswerFeedback`, `GroupedResults`, `zodRule` and `previewAnswer`. `RichText` and `MathsLatex` stay the only components allowed `v-html` (ADR-005).

**Previews are maths-only in version 1.** The preview request carries the student's answer as `latex` (`previewAnswerRequestSchema`), and the kit's `previewAnswer({ questionId, latex })` takes the same, so only a type whose answers are LaTeX can preview them. A preview for other notations would come as an additive minor version of the contract, beside these fields, not by changing them.

**First-party plugins.** MCQ, maths expression and STACK move into one workspace each under `plugins/` (`plugins/mcq`, `plugins/maths-expression`, `plugins/stack`), bundled into the images at build time. Their tests move with them.

**The archive.** A plugin installed into a running EngageEd (F15) arrives as one gzipped tar archive, built by the SDK, holding:

- `manifest.json`;
- `server.mjs`, the shared, server and checker parts, which the worker uses too;
- `web.mjs` and its chunks;
- `SIGNATURE`.

`vue`, `vuetify` and the SDK are left out of the bundles; a plugin uses the host's copies.

**The signature.** `SIGNATURE` is JSON, `{ "format": 1, "alg": …, "keyId": …, "sig": … }`, a detached signature over the archive's other files in a fixed order. It names its algorithm, so the algorithm can change without changing the format.

- Version 1 accepts `ed25519`, which Node verifies with its own `crypto`.
- `ml-dsa-65` (FIPS 204) and the hybrid `ed25519+ml-dsa-65` are reserved for when Node supports them natively, so archives can move to signatures that a quantum computer could not forge. Ed25519 is not broken today, and a signature is checked at every install, so there is no record-now, forge-later risk as there is for encryption.
- A site admin trusts publishers' keys by `keyId` in configuration.

F14 writes no signing or verifying code; F15 does.

**ADR-001, ADR-012, ADR-013 and ADR-014 amended.**

- ADR-001: across plugins, compile-time completeness gives way to the registry's checks (see Consequences).
- ADR-012: each adapter lives in its plugin's checker part, not in `packages/checkers/src/<type>.ts`; `CheckedQuestionType` is the plugins with a checker part; each checker's configuration is its plugin's `CHECKER_<envName>_*` variables; the contract's payload is the type's own, no longer LaTeX by name.
- ADR-013: an answer group and a stored check hold the answer as `canonical`, and the worker builds a check with the plugin's `toCheckRequest`.
- ADR-014: the preview's read-back is `reading`; a type without a checker answers `PREVIEW_NOT_SUPPORTED` (`PreviewNotMathsError` becomes `PreviewNotSupportedError`), and a type that is not installed answers 409 like a closed question.

**Note, 2026-12-30 (F18a).** The web app loads each bundled plugin's web part on demand. Every bundled web part used to be imported statically, and with it the plugin's shared part, so each new bundled type grew every page's first load, students' included. The four bundled types came to 5,115 bytes gzipped, and the first-load budget (B6) had no room for more. Each bundled plugin now has a `./descriptor` export, its type and label as plain data, and `WEB_PLUGINS` holds the descriptor beside a dynamic import of the web part. A bundled type then costs the first load only its descriptor (budget B7). The registry's checks on a bundled web part moved from the page's boot to `npm test`: `checkBundledWebPlugins` loads every entry and builds the registry from them, so a malformed bundled plugin fails CI by name.

**Note, 2027-01-01 (F18).** The plugin contract is now 1.1.0. It adds one optional field to the shared part, `audienceQuestions`, which a type may set only to `true`. A question of such a type is a Q&A slot: while it is on screen and open, students ask the instructor audience questions instead of answering it, core stores each one against the slot, and an answer to it is refused. Core never names the type that sets it, only asks the registry for the flag, and the registry's checks refuse any other value. A type that leaves it out collects answers as before, so every 1.0.0 plugin still works. The bundled Q&A slot, `plugins/qa`, is the first type to set it.

**Note, 2027-01-01 (F19).** Plugin contract 1.2.0 adds, without breaking a plugin written for 1.0.0 or 1.1.0, what the presenter view (ADR-017) needs to draw a type's results on the projector before the answer is revealed. A type's `results` component may take two optional props: `showCorrect`, true when absent, and when false nothing it draws says which answer is correct; and `groupLimit`, every group when absent, and when given a type that groups what students typed shows at most the smaller of it and the question's own number of groups, folds the rest into Other and offers no field to change it, while a type with fixed options ignores it. The kit's `GroupedResults` takes both. A web part declares that its results component honours them with an optional `resultsHideCorrect: true`; the shared checks refuse any other value, naming the plugin. Every bundled plugin declares it. A plugin that leaves it out still installs, and the projector shows a sentence in place of its results until the answer is revealed. A plugin that sets it requires `^1.2.0`.

## Why

The first of EngageEd's two USPs is that every question type is a plugin. While a type meant a dozen hand edits it was a convention, not a contract. Freezing it now, after MCQ and two maths types with checkers have run live, means it has met very different types. Freezing it without compile-time unions keeps the same plugin working when it is bundled and when it is installed live, which the unions could never do: an installed plugin's type is not known when core is compiled.

Pure parts with no I/O keep what is hard to get right (ownership, tokens, versions, concurrency) in core, keep a plugin reviewable, and leave the door open to sandboxing server code (isolated-vm or QuickJS) later. Namespaced ids, the manifest's publisher and licence, the SDK as the only import and fixed archive and signature formats cost little now and would be expensive to change once plugins exist outside this repository.

## Consequences

- ADR-001 valued that a change to a question type shows up as a compile error in all three apps. Inside a plugin that still holds: `defineServerPlugin` and `defineWebPlugin` type every part by the plugin's own types. Across plugins it gives way to checks when the registry is built, which refuse a malformed plugin before the process serves anything (a manifest that does not parse, a type it may not have, a missing upgrade step, a part without one of its functions or schemas, a clashing `envName`), and to the envelopes, which type the wire by what core owns.
- A plugin's in-process code runs with the API's privileges and on students' phones. Only a site admin installs one, from a signed archive, and installing from a web page will be off by default, as in Moodle. Accessibility and the `v-html` rule cannot be enforced on third-party components; the SDK documents them, and a catalogue would check them before listing.
- Node cannot unload a module, so a live upgrade (F15) keeps the old version in memory until the next restart.

## Alternatives

- Keeping the unions and generating them from the plugin list at build time. Rejected: it works only for plugins known when the images are built, so live install would need a second contract.
- Module federation for browser code. Rejected: a static import map for the host's shared modules and same-origin plugin modules is lighter and keeps the Content-Security-Policy at `script-src 'self'`.
- Plugins with database access, as Moodle's have. Rejected: it would put ownership and versioning in every plugin.
- minisign or Sigstore as the signature format. minisign is Ed25519 only, so a move to post-quantum signatures would mean a new format. Sigstore's keyless signing needs its transparency log or bundled trust roots, which offline university installs may not have. A small envelope that names its algorithm keeps both doors open.
