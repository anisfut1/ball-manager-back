import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState } from "../../test-support/fake-club-supabase.js";
import { resetRateLimits } from "../../security/rate-limit.js";

/** Jeton push de compte lié à la session qui l'a enregistré (docs/ACCOUNTS.md). Données fictives. */
let state: FakeClubSupabaseState;
/** Session portée par le prochain jeton d'accès vérifié. */
let sessionId: string | null;

vi.mock("../../auth/jwt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auth/jwt.js")>()),
  verifyAccessToken: vi.fn(async () => ({ id: "mere", email: "mere@example.test", emailConfirmed: true, sessionId })),
}));

vi.mock("../../db/client.js", () => ({
  createUserSupabaseClient: () => buildFakeClubSupabase(state),
  createServiceSupabaseClient: () => buildFakeClubSupabase(state),
  createAnonSupabaseClient: () => ({}),
}));

const { app } = await import("../../app.js");

const CLUB = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const SESSION_1 = "dddddddd-0000-4000-8000-000000000001";
const SESSION_2 = "dddddddd-0000-4000-8000-000000000002";
const TOKEN = "a".repeat(64);

const register = () =>
  app.request("/v1/public/clubs/club-a/account/push-token", {
    method: "PUT",
    headers: { "content-type": "application/json", authorization: "Bearer test-token" },
    body: JSON.stringify({ token: TOKEN, environment: "production" }),
  });

beforeEach(() => {
  resetRateLimits();
  sessionId = SESSION_1;
  state = makeFakeClubSupabaseState({ clubs: [{ ...CLUB }] });
});

describe("enregistrement : la session est stockée avec le jeton", () => {
  it("première fois : session du jeton d'accès", async () => {
    expect((await register()).status).toBe(204);
    expect(state.accountPushTokens).toEqual([expect.objectContaining({ token: TOKEN, auth_session_id: SESSION_1 })]);
  });

  it("jeton déjà connu : la session courante remplace l'ancienne", async () => {
    await register();
    sessionId = SESSION_2;
    expect((await register()).status).toBe(204);
    expect(state.accountPushTokens).toEqual([expect.objectContaining({ auth_session_id: SESSION_2 })]);
  });

  it("jeton d'accès sans session : enregistré quand même, sans session", async () => {
    sessionId = null;
    expect((await register()).status).toBe(204);
    expect(state.accountPushTokens).toEqual([expect.objectContaining({ auth_session_id: null })]);
  });
});
