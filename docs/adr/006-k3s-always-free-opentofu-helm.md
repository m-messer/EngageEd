# ADR-006: k3s on Always Free, OpenTofu + Helm

Status: Accepted (2026-11-16)

## Decision

One OCI Ampere A1 VM runs single-node k3s. OpenTofu provisions it, and Helm deploys the app. The same chart serves the hosted service and self-hosting universities.

## Why

It is real Kubernetes at £0 a month, so the chart is tested on Kubernetes from day one. OpenTofu keeps the IaC open-source (MPL), which matches an AGPL project.

## Alternatives

Managed EKS, AKS or GKE once there is licence revenue.
