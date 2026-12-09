import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState } from "../../test-support/fake-club-supabase.js";
import { resetRateLimits } from "../../security/rate-limit.js";
import type { PushResult, PushSender } from "./apns.js";

/** Envoi : APNs pour les jetons iOS seulement ; Android attend l'envoi FCM. Jetons factices. */
let state: FakeClubSupabaseState;

vi.mock("../../auth/jwt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auth/jwt.js")>()),
  verifyAccessToken: vi.fn(async () => ({ id: "mere", email: "mere@example.test", emailConfirmed: true, sessionId: null })),
}));

vi.mock("../../db/client.js", () => ({
  createUserSupabaseClient: () => buildFakeClubSupabase(state),
  createServiceSupabaseClient: () => buildFakeClubSupabase(state),
  createAnonSupabaseClient: () => ({}),
}));

const { app } = await import("../../app.js");
const { notify, processOutbox, pushTargets, sendTestPush, setPushSenderFactoryForTests } = await import("./service.js");

const CLUB = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const LINA = "44444444-4444-4444-8444-000000000001";
const IOS = "a".repeat(64);
const ANDROID_ACCOUNT = "Fake_Android:account-" + "z".repeat(20);
const ANDROID_DEVICE = "Fake_Android:device-" + "z".repeat(20);
const DAY = 24 * 3_600_000;

let sent: string[];
let iosAnswer: PushResult;
const db = () => buildFakeClubSupabase(state);

const accountToken = (token: string, platform: "ios" | "android") =>
  state.accountPushTokens.push({ id: `p-${state.accountPushTokens.length}`, user_id: "mere", club_id: CLUB.id, token, platform, environment: "production", auth_session_id: null, last_seen_at: new Date().toISOString(), revoked_at: null });

/** Lien personnel : session d'appareil active, droit adossé à un lien valide. */
const deviceToken = (token: string, platform: "ios" | "android") => {
  const future = new Date(Date.now() + DAY).toISOString();
  state.publicTokens.push({ id: "tok-lina", club_id: CLUB.id, licencie_id: LINA, revoked_at: null, expires_at: future } as never);
  state.deviceSessions.push({ id: "device-1", club_id: CLUB.id, expires_at: future, revoked_at: null });
  state.deviceSessionGrants.push({ session_id: "device-1", club_id: CLUB.id, licencie_id: LINA, token_id: "tok-lina" });
  state.devicePushTokens.push({ id: "dp-1", session_id: "device-1", club_id: CLUB.id, token, platform, environment: "production", revoked_at: null });
};

const convocation = () => notify(db(), { clubId: CLUB.id, kind: "CONVOCATION_NEW", dedupeKey: "convocation:c1:r1", licencieIds: [LINA], title: "Nouvelle convocation", body: "Message fictif", path: (slug) => `/public/${slug}/matchs/m1` });
const later = () => new Date(Date.now() + 3_600_000);
const allTokens = () => [...state.accountPushTokens, ...state.devicePushTokens];

beforeEach(() => {
  resetRateLimits();
  sent = [];
  iosAnswer = { ok: true };
  // Comme APNs : un jeton Android y serait refusé définitivement.
  const sender: PushSender = {
    send: async (token) => {
      sent.push(token);
      return token === IOS ? iosAnswer : { ok: false, status: 400, reason: "BadDeviceToken", permanent: true };
    },
    close: () => {},
  };
  setPushSenderFactoryForTests(() => sender);
  state = makeFakeClubSupabaseState({ clubs: [{ ...CLUB }] });
  state.accountLinks.push({ id: "l1", club_id: CLUB.id, user_id: "mere", licencie_id: LINA, status: "active", source: "admin" });
});
afterEach(() => vi.restoreAllMocks());

describe("outbox", () => {
  it("les cibles portent leur plateforme (comptes et liens personnels)", async () => {
    accountToken(IOS, "ios");
    deviceToken(ANDROID_DEVICE, "android");
    expect(await pushTargets(db(), CLUB.id, [LINA])).toEqual([
      { token: ANDROID_DEVICE, environment: "production", platform: "android" },
      { token: IOS, environment: "production", platform: "ios" },
    ]);
  });

  it("lot mixte : seul l'iOS part, la notification est envoyée", async () => {
    accountToken(IOS, "ios");
    accountToken(ANDROID_ACCOUNT, "android");
    deviceToken(ANDROID_DEVICE, "android");
    await convocation();
    expect(sent).toEqual([IOS]);
    expect(state.notificationOutbox[0]).toMatchObject({ status: "sent", devices_sent: 1, last_error: null });
    expect(allTokens().every((t) => t.revoked_at === null)).toBe(true);
  });

  it("Android seulement : ni envoi, ni révocation, ni réessai ; un log sans jeton", async () => {
    const logged: string[] = [];
    for (const method of ["error", "warn", "info", "log"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(JSON.stringify(args)));
    accountToken(ANDROID_ACCOUNT, "android");
    deviceToken(ANDROID_DEVICE, "android");
    await convocation();
    expect(state.notificationOutbox[0]).toMatchObject({ status: "sent", attempts: 1, devices_sent: 0, last_error: null });
    expect(await processOutbox(db(), { now: later() })).toMatchObject({ sent: 0, retried: 0, failed: 0 });
    expect(sent).toEqual([]);
    expect(allTokens().every((t) => t.revoked_at === null)).toBe(true);
    expect(logged.join("\n")).toMatch(/Android/);
    expect(logged.join("\n")).not.toContain("Fake_Android");
  });

  it("échec passager iOS : le réessai ne vise toujours que l'iOS", async () => {
    accountToken(IOS, "ios");
    accountToken(ANDROID_ACCOUNT, "android");
    iosAnswer = { ok: false, status: 503, reason: "ServiceUnavailable", permanent: false };
    await convocation();
    expect(state.notificationOutbox[0]).toMatchObject({ status: "pending", attempts: 1 });
    iosAnswer = { ok: true };
    expect(await processOutbox(db(), { now: later() })).toMatchObject({ sent: 1 });
    expect(sent).toEqual([IOS, IOS]);
  });
});

describe("notification de test", () => {
  it("lien personnel Android : not_configured, sans envoi ni révocation", async () => {
    deviceToken(ANDROID_DEVICE, "android");
    expect(await sendTestPush(db(), { id: "device-1", clubId: CLUB.id })).toEqual({ status: "not_configured", reason: null });
    expect(sent).toEqual([]);
    expect(allTokens().every((t) => t.revoked_at === null)).toBe(true);
  });

  it("compte Android : not_configured, sans envoi ni révocation", async () => {
    accountToken(ANDROID_ACCOUNT, "android");
    const res = await app.request("/v1/public/clubs/club-a/account/push-test", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer test-token" }, body: JSON.stringify({ token: ANDROID_ACCOUNT, platform: "android" }) });
    expect(await res.json()).toEqual({ status: "not_configured", reason: null });
    expect(sent).toEqual([]);
    expect(allTokens().every((t) => t.revoked_at === null)).toBe(true);
  });
});
