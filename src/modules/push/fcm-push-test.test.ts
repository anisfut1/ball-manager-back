import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState } from "../../test-support/fake-club-supabase.js";
import { resetRateLimits } from "../../security/rate-limit.js";
import type { PushMessage, PushResult, PushSender } from "./apns.js";

/** « Notification de test » : FCM pour Android, APNs inchangé pour iOS. Jetons factices. */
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
const { sendTestPush, setFcmSenderFactoryForTests, setPushSenderFactoryForTests } = await import("./service.js");

const CLUB = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const IOS = "a".repeat(64);
const ANDROID = "Fcm-Test-Token:" + "z".repeat(20);
const SESSION = { id: "device-1", clubId: CLUB.id };

let apns: PushMessage[];
let fcm: PushMessage[];
let fcmAnswer: PushResult;
const db = () => buildFakeClubSupabase(state);
const fake = (log: () => PushMessage[], answer: () => PushResult): PushSender => ({
  send: async (_token, _environment, message) => {
    log().push(message);
    return answer();
  },
  close: () => {},
});

const accountToken = (token: string, platform: "ios" | "android") =>
  state.accountPushTokens.push({ id: "p-1", user_id: "mere", club_id: CLUB.id, token, platform, environment: "production", auth_session_id: null, last_seen_at: new Date().toISOString(), revoked_at: null });
const deviceToken = (token: string, platform: "ios" | "android") => state.devicePushTokens.push({ id: "dp-1", session_id: "device-1", club_id: CLUB.id, token, platform, environment: "production", revoked_at: null });

const accountTest = async (token: string, platform: "ios" | "android") => {
  const res = await app.request("/v1/public/clubs/club-a/account/push-test", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer test-token" }, body: JSON.stringify({ token, platform }) });
  return res.json();
};

beforeEach(() => {
  resetRateLimits();
  apns = [];
  fcm = [];
  fcmAnswer = { ok: true };
  setPushSenderFactoryForTests(() => fake(() => apns, () => ({ ok: true })));
  setFcmSenderFactoryForTests(() => fake(() => fcm, () => fcmAnswer));
  state = makeFakeClubSupabaseState({ clubs: [{ ...CLUB }] });
  state.accountLinks.push({ id: "l1", club_id: CLUB.id, user_id: "mere", licencie_id: "44444444-4444-4444-8444-000000000001", status: "active", source: "admin" });
});

const ANDROID_MESSAGE = { title: "Ball Manager", body: "Les notifications fonctionnent sur ce téléphone.", path: "/public/club-a/accueil", threadId: "TEST" };

describe("notification de test Android", () => {
  it("compte : envoi par FCM, « ce téléphone », sans clé d'idempotence", async () => {
    accountToken(ANDROID, "android");
    expect(await accountTest(ANDROID, "android")).toEqual({ status: "sent", reason: null });
    expect(fcm).toEqual([ANDROID_MESSAGE]);
    expect(apns).toEqual([]);
  });

  it("lien personnel : envoi par FCM, même sans APNs", async () => {
    setPushSenderFactoryForTests(() => null);
    deviceToken(ANDROID, "android");
    expect(await sendTestPush(db(), SESSION)).toEqual({ status: "sent", reason: null });
    expect(fcm).toEqual([ANDROID_MESSAGE]);
  });

  it("FCM non configuré : not_configured, sans envoi ni révocation", async () => {
    setFcmSenderFactoryForTests(() => null);
    accountToken(ANDROID, "android");
    expect(await accountTest(ANDROID, "android")).toEqual({ status: "not_configured", reason: null });
    expect(apns).toEqual([]);
    expect(state.accountPushTokens[0]?.revoked_at).toBeNull();
  });

  it("jeton désinscrit : failed et révoqué", async () => {
    fcmAnswer = { ok: false, status: 404, reason: "FCM:UNREGISTERED", permanent: true };
    accountToken(ANDROID, "android");
    expect(await accountTest(ANDROID, "android")).toEqual({ status: "failed", reason: "FCM:UNREGISTERED" });
    expect(state.accountPushTokens[0]?.revoked_at).not.toBeNull();
  });

  it("jeton inconnu, sans APNs : no_token", async () => {
    setPushSenderFactoryForTests(() => null);
    expect(await accountTest(ANDROID, "android")).toEqual({ status: "no_token", reason: null });
  });
});

describe("notification de test iOS inchangée", () => {
  it("« cet iPhone », par APNs", async () => {
    accountToken(IOS, "ios");
    expect(await accountTest(IOS, "ios")).toEqual({ status: "sent", reason: null });
    expect(apns).toEqual([{ title: "Ball Manager", body: "Les notifications fonctionnent sur cet iPhone.", path: "/public/club-a/accueil", threadId: "TEST" }]);
    expect(fcm).toEqual([]);
  });

  it("sans APNs : not_configured, avec ou sans jeton, même si FCM est configuré", async () => {
    setPushSenderFactoryForTests(() => null);
    expect(await accountTest(IOS, "ios")).toEqual({ status: "not_configured", reason: null });
    accountToken(IOS, "ios");
    expect(await accountTest(IOS, "ios")).toEqual({ status: "not_configured", reason: null });
    expect(fcm).toEqual([]);
  });

  it("APNs sans jeton : no_token", async () => {
    expect(await sendTestPush(db(), SESSION)).toEqual({ status: "no_token", reason: null });
  });
});
