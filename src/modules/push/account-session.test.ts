import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState } from "../../test-support/fake-club-supabase.js";
import { resetRateLimits } from "../../security/rate-limit.js";
import type { PushSender } from "./apns.js";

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
const { notify, OUTBOX_MAX_ATTEMPTS, processOutbox, pushTargets, setPushSenderFactoryForTests } = await import("./service.js");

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

describe("envoi : seulement aux comptes dont la session existe encore", () => {
  const LINA = "44444444-4444-4444-8444-000000000001";
  const PERSONAL = "b".repeat(64);
  const DAY = 24 * 3_600_000;
  let sent: string[];
  const db = () => buildFakeClubSupabase(state);
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const accountToken = (token: string, authSessionId: string | null, lastSeenAt = ago(0), userId = "mere") =>
    state.accountPushTokens.push({ id: `p-${state.accountPushTokens.length}`, user_id: userId, club_id: CLUB.id, token, platform: "ios", environment: "production", auth_session_id: authSessionId, last_seen_at: lastSeenAt, revoked_at: null });
  const convocation = () => notify(db(), { clubId: CLUB.id, kind: "CONVOCATION_NEW", dedupeKey: "convocation:c1:r1", licencieIds: [LINA], title: "Nouvelle convocation", body: "Message fictif", path: (slug) => `/public/${slug}/matchs/m1` });
  /** Lien personnel : session d'appareil active, droit adossé à un lien valide. */
  const personalDevice = () => {
    state.publicTokens.push({ id: "tok-lina", club_id: CLUB.id, licencie_id: LINA, revoked_at: null, expires_at: ago(-DAY) } as never);
    state.deviceSessions.push({ id: "device-1", club_id: CLUB.id, expires_at: ago(-DAY), revoked_at: null });
    state.deviceSessionGrants.push({ session_id: "device-1", club_id: CLUB.id, licencie_id: LINA, token_id: "tok-lina" });
    state.devicePushTokens.push({ id: "dp-1", session_id: "device-1", club_id: CLUB.id, token: PERSONAL, environment: "production", revoked_at: null });
  };

  beforeEach(() => {
    sent = [];
    const sender: PushSender = {
      send: async (token) => {
        sent.push(token);
        return { ok: true };
      },
      close: () => {},
    };
    setPushSenderFactoryForTests(() => sender);
    state.accountLinks.push({ id: "l1", club_id: CLUB.id, user_id: "mere", licencie_id: LINA, status: "active", source: "admin" });
    state.accountLinks.push({ id: "l2", club_id: CLUB.id, user_id: "pere", licencie_id: LINA, status: "active", source: "admin" });
    state.authSessions.push({ id: SESSION_1, user_id: "mere", not_after: null });
  });
  afterEach(() => vi.useRealTimers());

  it("session valide : envoi inchangé (jeton et environnement)", async () => {
    accountToken(TOKEN, SESSION_1);
    expect(await pushTargets(db(), CLUB.id, [LINA])).toEqual([{ token: TOKEN, environment: "production", platform: "ios" }]);
    await convocation();
    expect(sent).toEqual([TOKEN]);
  });

  it("session supprimée : aucun envoi", async () => {
    accountToken(TOKEN, SESSION_1);
    state.authSessions = [];
    await convocation();
    expect(sent).toEqual([]);
    expect(state.notificationOutbox[0]).toEqual(expect.objectContaining({ status: "sent", devices_sent: 0 }));
  });

  it("jeton sans session : envoyable s'il a été vu depuis moins de 30 jours", async () => {
    accountToken("c".repeat(64), null, ago(29 * DAY));
    accountToken("d".repeat(64), null, ago(31 * DAY));
    expect((await pushTargets(db(), CLUB.id, [LINA])).map((t) => t.token)).toEqual(["c".repeat(64)]);
  });

  it("une seule requête pour tout le lot, limitée au club et aux comptes qui suivent le licencié", async () => {
    accountToken(TOKEN, SESSION_1);
    accountToken("c".repeat(64), null, ago(0), "pere");
    await pushTargets(db(), CLUB.id, [LINA]);
    expect(state.accountPushTargetsCalls).toEqual([{ p_club_id: CLUB.id, p_user_ids: ["mere", "pere"] }]);
  });

  it("lecture des sessions en panne : aucun envoi, nouvel essai, puis envoi au retour", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date"] });
    accountToken(TOKEN, SESSION_1);
    personalDevice();
    state.accountPushTargetsError = true;
    await convocation();
    expect(sent).toEqual([]);
    expect(state.notificationOutbox[0]).toEqual(expect.objectContaining({ status: "pending", attempts: 1 }));

    state.accountPushTargetsError = false;
    vi.setSystemTime(new Date(Date.now() + 2 * 60_000));
    expect(await processOutbox(db())).toEqual(expect.objectContaining({ sent: 1 }));
    expect([...sent].sort()).toEqual([TOKEN, PERSONAL].sort());
  });

  it("panne persistante : en échec après le nombre maximal d'essais, sans jamais envoyer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date"] });
    accountToken(TOKEN, SESSION_1);
    state.accountPushTargetsError = true;
    await convocation();
    for (let i = 1; i < OUTBOX_MAX_ATTEMPTS; i += 1) {
      vi.setSystemTime(new Date(Date.now() + 60 * 60_000));
      await processOutbox(db());
    }
    expect(state.notificationOutbox[0]).toEqual(expect.objectContaining({ status: "failed", attempts: OUTBOX_MAX_ATTEMPTS }));
    expect(sent).toEqual([]);
  });

  it("lien personnel : inchangé, même sans aucune session de compte", async () => {
    personalDevice();
    state.authSessions = [];
    await convocation();
    expect(sent).toEqual([PERSONAL]);
  });
});
