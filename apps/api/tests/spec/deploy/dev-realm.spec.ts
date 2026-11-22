import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Instructors are matched by (oidc_issuer, oidc_subject), and Keycloak's
// subject is the user's id. Without a fixed id, recreating the dev `idp`
// re-imports the realm with fresh ids and strands every dev instructor's row.
const realm = JSON.parse(
	readFileSync(new URL("../../../../../deploy/compose/keycloak/realm.json", import.meta.url), "utf8"),
) as { users: { username: string; id?: string }[] };

describe("dev identity provider realm", () => {
	it("gives every user a fixed, distinct id", () => {
		const ids = realm.users.map((user) => user.id);
		for (const id of ids) {
			expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		}
		expect(new Set(ids).size).toBe(ids.length);
	});
});
