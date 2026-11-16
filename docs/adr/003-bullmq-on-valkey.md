# ADR-003: BullMQ on Redis-compatible Valkey

Status: Accepted (2026-11-16)

## Decision

Answers are acknowledged immediately and queued. The worker batches aggregates and pushes results to the session room.

## Why

This keeps the Celery idea of absorbing bursts without adding Python. Valkey is BSD-licensed, so it causes no licence questions for on-prem users.

## Alternatives

Redis 8 or a managed Redis can be swapped in on larger installs.
