import { describe, expect, it } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState } from "../../test-support/fake-club-supabase.js";
import { createAdminSession, isAccountAdminAnywhere, isAccountClubAdmin, type PasswordAuth } from "./admin-session.js";

const CLUB_A = "aaaaaaaa-0000-0000-0000-000000000000";
const CLUB_B = "bbbbbbbb-0000-0000-0000-000000000000";

function setup() {
  const state = makeFakeClubSupabaseState({
    memberships: [
      { id: "m-admin-a", club_id: CLUB_A, user_id: "fake-admin-a", status: "active" },
      { id: "m-admin-b", club_id: CLUB_B, user_id: "fake-admin-b", status: "active" },
      { id: "m-coach-a", club_id: CLUB_A, user_id: "fake-coach", status: "active" },
      { id: "m-old-admin", club_id: CLUB_A, user_id: "fake-old-admin", status: "suspended" },
    ],
    roles: [
      { membership_id: "m-admin-a", role: "club_admin", scope_team_id: null },
      { membership_id: "m-admin-b", role: "club_admin", scope_team_id: null },
      { membership_id: "m-coach-a", role: "coach", scope_team_id: null },
      { membership_id: "m-old-admin", role: "club_admin", scope_team_id: null },
    ],
  });
  return buildFakeClubSupabase(state);
}

function authFor(userId: string): PasswordAuth {
  const session = { access_token: "test-token", refresh_token: "test-refresh", expires_at: 2_000_000_000, user: { id: userId, email: `${userId}@example.test` } };
  return {
    signInWithPassword: async () => ({ data: { session } as never, error: null }),
    refreshSession: async () => ({ data: { session } as never, error: null }),
  };
}

describe("isAccountAdminAnywhere : club_admin actif dans n'importe quel club", () => {
  it("admin d'un autre club : oui ; admin du club : oui", async () => {
    const db = setup();
    expect(await isAccountAdminAnywhere(db, "fake-admin-b")).toBe(true);
    expect(await isAccountAdminAnywhere(db, "fake-admin-a")).toBe(true);
  });

  it("coach, adhésion non active, inconnu : non", async () => {
    const db = setup();
    expect(await isAccountAdminAnywhere(db, "fake-coach")).toBe(false);
    expect(await isAccountAdminAnywhere(db, "fake-old-admin")).toBe(false);
    expect(await isAccountAdminAnywhere(db, "fake-unknown")).toBe(false);
  });
});

describe("sentinelle : isAccountClubAdmin et la connexion admin restent limités au club courant", () => {
  it("isAccountClubAdmin ne voit pas l'autre club", async () => {
    const db = setup();
    expect(await isAccountClubAdmin(db, CLUB_A, "fake-admin-a")).toBe(true);
    expect(await isAccountClubAdmin(db, CLUB_A, "fake-admin-b")).toBe(false);
  });

  it("l'admin du club B ne peut pas ouvrir une session admin du club A", async () => {
    const db = setup();
    await expect(createAdminSession(db, authFor("fake-admin-b"), CLUB_A, "x@example.test", "test-pass")).rejects.toMatchObject({ status: 403, code: "ADMIN_ROLE_REQUIRED" });
    expect((await createAdminSession(db, authFor("fake-admin-a"), CLUB_A, "x@example.test", "test-pass")).clubId).toBe(CLUB_A);
  });
});
