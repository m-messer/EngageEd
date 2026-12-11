# ADR-001: TypeScript end to end

Status: Accepted (2026-11-16), amended 2026-11-27 (ADR-012), 2026-12-11 (ADR-015)

## Decision

The Express API, the BullMQ workers and the Vue app are all TypeScript and share one `packages/shared` package for question, response and event types.

Checker backends (ADR-012) are the exception: a computer algebra system that judges maths answers may be written in another language, because it runs in its own internal container behind HTTP. The checker contract and every adapter that calls a backend stay TypeScript, and no backend code is linked into an app.

## Why

The repo is already TypeScript. With one language, a part-time solo developer switches context less, and a change to a question type shows up as a compile error in all three apps.

## Alternatives

Flask + Celery, from the original stack notes. Replaced by this decision.
