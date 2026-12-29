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

/** The repository's root, which the compose file and the sample plugin are found from. */
export const REPOSITORY_ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * The compose files of the running stack, separated by commas, relative to the
 * repository's root or absolute, and its project name when it has its own.
 * The live install spec runs the plugins command in the stack's api service,
 * as an operator does, and reads its containers' start times.
 */
export const COMPOSE_FILES = (process.env.E2E_COMPOSE_FILES ?? "deploy/compose/docker-compose.yml")
	.split(",")
	.map((file) => file.trim())
	.filter((file) => file !== "");
export const COMPOSE_PROJECT = process.env.E2E_COMPOSE_PROJECT ?? "";

/**
 * The key the live install spec signs the sample plugin with: a private key
 * file as `engageed-plugin keygen` writes it, and the key id it signs as. The
 * stack must trust its public key for the sample's id in
 * PLUGIN_TRUSTED_KEYS. No private key is committed: CI makes one before the
 * stack starts, and a developer makes their own (see README.md).
 */
export const PLUGIN_KEY_FILE = process.env.E2E_PLUGIN_KEY_FILE ?? "";
export const PLUGIN_KEY_ID = process.env.E2E_PLUGIN_KEY_ID ?? "e2e";
