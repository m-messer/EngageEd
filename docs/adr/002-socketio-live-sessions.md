# ADR-002: Socket.IO for live sessions

Status: Accepted (2026-11-16)

## Decision

Live traffic uses Socket.IO: one room per session, the Redis adapter so API replicas share rooms, and automatic fallback to long-polling.

## Why

Campus Wi-Fi and some proxies drop WebSockets. Fallback matters more than raw speed when 300 phones join at once.

## Alternatives

Server-Sent Events plus POST. Simpler, but with no rooms and no ack semantics.
