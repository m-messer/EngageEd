# ADR-004: Postgres via CloudNativePG + Drizzle

Status: Accepted (2026-11-16)

## Decision

Postgres 16 is the only durable store. On Kubernetes the CloudNativePG operator runs it in-cluster with continuous backup to S3-compatible object storage. Drizzle provides the typed schema and migrations.

## Why

There is no free managed Postgres that lasts, and Bitnami charts are no longer a safe default. CNPG works the same on k3s, EKS and university clusters.

## Alternatives

Compose installs use the plain `postgres:16` image with a `pg_dump` cron.
