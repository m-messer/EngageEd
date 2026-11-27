# ADR-012: Checkers judge answers behind a facade, in internal containers

Status: Accepted (2026-11-27)

## Decision

Some question types cannot judge an answer by comparing it with the right one: `2(x+1)` and `2x+2` are the same answer to a maths question. Such a type brings a checker, a program that decides whether two pieces of maths are equivalent. EngageEd owns the contract a checker meets, so a type can bring one without the rest of the platform knowing how it works. F13 freezes this contract as part of plugin contract v1.

**The contract.** A checker is an object with two methods, declared as the `Checker` interface in `packages/checkers` (`@engageed/checkers`):

- `check`, given the references (the type's accepted or teacher answers), the student's response and the type's own settings, answers whether the response is correct and, when the backend gives one, the response as it read it back, as LaTeX.
- `equivalent`, given two answers and the settings, answers whether they are the same answer. Grouping answers (ADR-013) is built on it.

Both take LaTeX, as the maths input sends it, and an `AbortSignal`, and must stop work and reject when it fires. Neither returns feedback text: what a student reads is the question type's business, built from the result.

**The facade.** `CheckerFacade` is the only thing the worker and the API call. It looks the adapter up by question type in a registry over the checked types (`CheckedQuestionType`, a list of its own until F13 derives it from the plugin registry), where each type's adapter takes that type's settings (`CheckerSettingsByType`), so an adapter given the wrong settings does not compile. The registry is partial while adapters land one slice at a time: `has(type)` says whether a type has one, and a call for a type without one fails as `CheckerUnavailableError`. F13 may make the registry complete, so a checked type without an adapter does not compile. It owns the time limit, with `AbortSignal.timeout` per call from the app's configuration, so no adapter can forget one, and races each call against it, so an adapter that ignores its signal still cannot hold the caller. It turns every failure into one of three errors: `CheckerTimeoutError` (no answer in time), `CheckerUnavailableError` (the backend could not be reached, answered with an error status or with a body that does not parse) and `CheckerRejectedError` (the backend could not read the input, such as LaTeX it cannot parse). Its own three errors pass through; any other error is `CheckerUnavailableError`, with a message of the facade's own, since a backend may echo an answer into its error. It logs the type, the outcome and the time taken, never the answers.

**Adapters.** Each type's adapter is its own file, `packages/checkers/src/<type>.ts`, beside the type's schemas and modules (CLAUDE.md). It turns the contract's call into the backend's request and the backend's answer back into the contract's result. `@engageed/checkers/testing` has a fake checker and fake backends, so unit and integration tests run without the containers.

- The maths expression adapter speaks to Lambda Feedback's compareExpressions (MIT, Python with SymPy), with its LaTeX parsing on. compareExpressions speaks µEd, Lambda Feedback's evaluation protocol. Here µEd is only that adapter's wire protocol; it is not EngageEd's contract, and nothing outside the adapter knows it.
- The STACK adapter speaks to the STACK API (GPL-3.0) on goemaxima, which runs Maxima. For each call it builds a one-input, one-response-tree STACK question from a template with the teacher answer and the chosen answer test, and asks the API to grade the response; `equivalent` grades one answer with the other as the teacher answer under algebraic equivalence. STACK reads Maxima, not LaTeX, so the adapter converts: Compute Engine (MIT) parses the LaTeX into MathJSON, and a small serialiser writes Maxima. The serialiser supports a closed set of constructs; anything outside it is `CheckerRejectedError`, so an answer it cannot translate is "could not check", never incorrect.

**Backends.** Each backend runs as its own compose service on a network marked `internal: true`, reachable only by the worker and the API. It publishes no port, has no database access, holds no secrets and cannot reach the internet. It has CPU and memory caps and restarts unless stopped. The adapters find it by a URL from the app's configuration. A backend outage never takes the API down: the API calls a checker only on the instructor's save (ADR-013), where it answers 503, and the worker records the answer as "could not check".

**Where checkers are called.** By the worker's evaluate job, and by the API when an instructor creates or replaces a question of a checked type, to refuse an accepted or teacher answer the checker cannot read. Never on the request path of the answer write, the results route or `GET /api/participants/me/question`, which read stored checks (ADR-013).

**ADR-001 amended.** The apps, the contract and the adapters stay TypeScript, and no checker code is linked into an app. A checker's backend may be written in another language, because it sits behind HTTP in its own container: rewriting SymPy or Maxima in TypeScript is not on offer.

**Licences.** compareExpressions is MIT. The STACK API and goemaxima are GPL-3.0 and run as separate programs that EngageEd talks to over HTTP; EngageEd is AGPL-3.0-or-later, which is compatible either way.

## Why

Maths equivalence needs a computer algebra system, and the good ones are large, written in Python or Lisp, and sometimes slow or stuck on a hostile input. Running them as separate containers keeps that work out of the API's event loop and lets a time limit end it. Keeping them on an internal network with nothing to steal limits what a crafted answer can do to a CAS that can read files or run for minutes.

A small interface of EngageEd's own lets F13 freeze a contract we control, and lets a type change backends without touching the worker or the API. Putting the time limit, the error mapping and the logging in one facade means every type gets them the same way, and the worker's failure handling (ADR-013) depends only on the three errors.

## Alternatives

- Adopting µEd as the platform's checker contract. Rejected: it describes one evaluation request with feedback text tied to Lambda Feedback's grading model, not the pairwise equivalence grouping needs; STACK does not speak it, so its adapter would translate twice; and freezing it into F13 would tie our contract to another project's releases. compareExpressions keeps it as its wire protocol.
- A computer algebra system in TypeScript, in process (Compute Engine's own comparison, nerdamer, math.js). Rejected: their equivalence is weaker, often numeric sampling or limited simplification, and synchronous work in the API or the worker cannot be cut off by a timeout without a separate thread or process anyway.
- A hosted checking service. Rejected: student answers would leave the box, and checking would depend on a network and a provider outside the install.
- Each type calling its backend directly, with its own timeout. Rejected: the time limit and the failure handling would be repeated per type, and a type that forgot either could hold a worker forever.
