# ADR-007: Instructors sign in by OpenID Connect single sign-on only

Status: Accepted (2026-11-17)

## Decision

Instructors sign in only through their institution's identity provider, over OpenID Connect: the authorization code flow with PKCE (S256), a nonce, `response_mode=query` and the ID token validated by openid-client. EngageEd keeps no local accounts, passwords or registration. The provider is configured by its issuer (`OIDC_ISSUER` and friends), so Entra ID, Keycloak, Google Workspace and others work without code changes; the compose stack ships a dev Keycloak.

An instructor is the provider's (`iss`, `sub`) pair. Anyone the provider signs in gets an account on their first sign-in, and their email and display name are refreshed from the ID token on every sign-in. Who may use EngageEd is decided at the provider (for example Entra ID's "assignment required"), not here.

An email that already belongs to a different (`iss`, `sub`) is refused, never linked. A missing email, or `email_verified: false`, is refused too; an absent `email_verified` is accepted because Entra ID never sends that claim (it only vouches for addresses in the tenant's own domains), so for Entra the provider's control of the address is what we rely on.

An institution can reassign an address: a leaver's email goes to a new member of staff, who then gets `email_conflict` because the old row still holds it. An operator clears that by checking the old row is really stale (the leaver no longer signs in, its `oidc_subject` is not the newcomer's) and then either deleting it, which also deletes that instructor's collections and sessions, or freeing the address while keeping the data, for example `update users set email = 'retired+' || id || '@invalid' where id = '<old id>'`. The newcomer's next sign-in then creates their own account. There is no admin screen for this yet.

Logout ends the EngageEd session only. Signing out of the provider (RP-initiated logout) is left for later.

## Why

Universities already run single sign-on with MFA, joiner and leaver processes and audit. Passwords of our own would duplicate that badly: hashing, reset emails, lockout and credential stuffing all become our problem, and staff get one more password. One sign-in path also means one set of tests and one attack surface.

OpenID Connect over SAML: it is what openid-client, Keycloak, Entra ID and Google all speak natively, it needs no XML signature handling, and the code flow with PKCE suits a server-rendered redirect. Institutions that only offer SAML can put Keycloak or their federation's proxy in front.

Linking accounts by email would let anyone who controls an address at some provider (or a provider that does not verify emails) take over an existing instructor. Refusing is safe, and the rare legitimate case (an institution changing provider) is an admin task.

## Alternatives

Email and password with argon2, which F3 first shipped and this replaces. SAML 2.0 directly, rejected above. A hosted identity broker (Auth0 and similar), which would add a paid dependency and another place student-adjacent data flows through.
