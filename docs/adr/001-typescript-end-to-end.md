# ADR-001: TypeScript end to end

Status: Accepted (2026-11-16)

## Decision

The Express API, the BullMQ workers and the Vue app are all TypeScript and share one `packages/shared` package for question, response and event types.

## Why

The repo is already TypeScript. With one language, a part-time solo developer switches context less, and a change to a question type shows up as a compile error in all three apps.

## Alternatives

Flask + Celery, from the original stack notes. Replaced by this decision.
