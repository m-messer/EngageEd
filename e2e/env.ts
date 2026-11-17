/**
 * Where the suite finds the stack and who it signs in as. The defaults are the
 * compose dev stack with the `dev-idp` profile. The instructors are the dev
 * realm's (deploy/compose/keycloak/realm.json), whose passwords are published
 * there and are not secrets; override them to run against another provider.
 */

import { fileURLToPath } from "node:url";

/** A path inside this workspace, whatever directory Playwright was started from. */
const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

export const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:8080";
export const IDP_URL = process.env.E2E_IDP_URL ?? "http://localhost:8180";
export const IDP_REALM = process.env.E2E_IDP_REALM ?? "engageed";

export interface Instructor {
	/** What the instructor types into the identity provider's username field. */
	username: string;
	password: string;
	/** The display name EngageEd shows once they are signed in. */
	displayName: string;
	/** Where their saved sign-in lives. */
	storageState: string;
}

export const ALICE: Instructor = {
	username: process.env.E2E_ALICE_USERNAME ?? "alice@example.org",
	password: process.env.E2E_ALICE_PASSWORD ?? "alice-dev-only",
	displayName: process.env.E2E_ALICE_DISPLAY_NAME ?? "Alice Example",
	storageState: here(".auth/alice.json"),
};

export const BOB: Instructor = {
	username: process.env.E2E_BOB_USERNAME ?? "bob@example.org",
	password: process.env.E2E_BOB_PASSWORD ?? "bob-dev-only",
	displayName: process.env.E2E_BOB_DISPLAY_NAME ?? "Bob Example",
	storageState: here(".auth/bob.json"),
};
