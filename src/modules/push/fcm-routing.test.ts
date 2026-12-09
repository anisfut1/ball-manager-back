import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEnvCacheForTests } from "../../config/env.js";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState } from "../../test-support/fake-club-supabase.js";
import type { PushMessage, PushResult, PushSender } from "./apns.js";
import { createFcmAccessTokenProvider, createFcmSender, resetFcmForTests } from "./fcm.js";
import { notify, processOutbox, setFcmSenderFactoryForTests, setPushSenderFactoryForTests, type NotificationKind } from "./service.js";

/** Routage de l'outbox : iOS vers APNs, Android vers FCM. Aucun appel réseau, jetons factices. */

const CLUB = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const LINA = "44444444-4444-4444-8444-000000000001";
const IOS = "a".repeat(64);
const ANDROID = "Fcm-Test-Token";
const DAY = 24 * 3_600_000;

let state: FakeClubSupabaseState;
let apns: { token: string; message: PushMessage }[];
let fcm: { token: string; message: PushMessage }[];
let order: string[];
let apnsAnswer: PushResult;
let fcmAnswer: PushResult;
const db = () => buildFakeClubSupabase(state);

const fake = (log: () => { token: string; message: PushMessage }[], answer: () => PushResult, platform: string): PushSender => ({
  send: async (token, _environment, message) => {
    log().push({ token, message });
    order.push(platform);
    return answer();
  },
  close: () => {},
});
const useApns = () => setPushSenderFactoryForTests(() => fake(() => apns, () => apnsAnswer, "ios"));
const useFcm = () => setFcmSenderFactoryForTests(() => fake(() => fcm, () => fcmAnswer, "android"));

const accountToken = (token: string, platform: "ios" | "android") =>
  state.accountPushTokens.push({ id: `p-${state.accountPushTokens.length}`, user_id: "mere", club_id: CLUB.id, token, platform, environment: "production", auth_session_id: null, last_seen_at: new Date().toISOString(), revoked_at: null });

const deviceToken = (token: string, platform: "ios" | "android") => {
  const future = new Date(Date.now() + DAY).toISOString();
  state.publicTokens.push({ id: "tok-lina", club_id: CLUB.id, licencie_id: LINA, revoked_at: null, expires_at: future } as never);
  state.deviceSessions.push({ id: "device-1", club_id: CLUB.id, expires_at: future, revoked_at: null });
  state.deviceSessionGrants.push({ session_id: "device-1", club_id: CLUB.id, licencie_id: LINA, token_id: "tok-lina" });
  state.devicePushTokens.push({ id: "dp-1", session_id: "device-1", club_id: CLUB.id, token, platform, environment: "production", revoked_at: null });
};

const convocation = (kind: NotificationKind = "CONVOCATION_NEW", key = "convocation:c1:r1") =>
  notify(db(), { clubId: CLUB.id, kind, dedupeKey: key, licencieIds: [LINA], title: `Titre ${kind}`, body: `Corps ${kind}`, path: (slug) => `/public/${slug}/matchs/m1` });
const later = () => new Date(Date.now() + 3_600_000);
const row = () => state.notificationOutbox[0];
const allTokens = () => [...state.accountPushTokens, ...state.devicePushTokens];
const captureLogs = () => {
  const logged: string[] = [];
  for (const method of ["error", "warn", "info", "log"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
  return logged;
};

beforeEach(() => {
  apns = [];
  fcm = [];
  order = [];
  apnsAnswer = { ok: true };
  fcmAnswer = { ok: true };
  useApns();
  useFcm();
  resetEnvCacheForTests();
  resetFcmForTests();
  state = makeFakeClubSupabaseState({ clubs: [{ ...CLUB }] });
  state.accountLinks.push({ id: "l1", club_id: CLUB.id, user_id: "mere", licencie_id: LINA, status: "active", source: "admin" });
});
afterEach(() => vi.restoreAllMocks());

describe("routage par plateforme", () => {
  it("iOS seul : APNs uniquement", async () => {
    accountToken(IOS, "ios");
    await convocation();
    expect(apns.map((s) => s.token)).toEqual([IOS]);
    expect(fcm).toEqual([]);
    expect(row()).toMatchObject({ status: "sent", devices_sent: 1, last_error: null });
  });

  it("Android seul : FCM uniquement, casse du jeton conservée", async () => {
    accountToken(ANDROID, "android");
    await convocation();
    expect(fcm.map((s) => s.token)).toEqual([ANDROID]);
    expect(apns).toEqual([]);
    expect(row()).toMatchObject({ status: "sent", devices_sent: 1, last_error: null });
  });

  it("lot mixte : iOS d'abord, chacun vers son service", async () => {
    accountToken(ANDROID, "android");
    accountToken(IOS, "ios");
    await convocation();
    expect(order).toEqual(["ios", "android"]);
    expect(row()).toMatchObject({ status: "sent", devices_sent: 2 });
  });

  it("FCM absent : Android écarté sans envoi, révocation ni réessai", async () => {
    setFcmSenderFactoryForTests(() => null);
    const logged = captureLogs();
    accountToken(ANDROID, "android");
    await convocation();
    expect(row()).toMatchObject({ status: "sent", attempts: 1, devices_sent: 0, last_error: null });
    expect(allTokens()[0]?.revoked_at).toBeNull();
    expect(logged.join("\n")).toMatch(/Android/);
    expect(logged.join("\n")).not.toContain(ANDROID);
  });

  it("FCM sans APNs : Android servi, iOS écarté sans révocation", async () => {
    setPushSenderFactoryForTests(() => null);
    accountToken(IOS, "ios");
    accountToken(ANDROID, "android");
    await convocation();
    expect(fcm).toHaveLength(1);
    expect(apns).toEqual([]);
    expect(row()).toMatchObject({ status: "sent", devices_sent: 1 });
    expect(allTokens().every((t) => t.revoked_at === null)).toBe(true);
  });

  it("aucun des deux : rien n'est mis en file", async () => {
    setPushSenderFactoryForTests(() => null);
    setFcmSenderFactoryForTests(() => null);
    accountToken(ANDROID, "android");
    await convocation();
    expect(state.notificationOutbox).toEqual([]);
    expect(await processOutbox(db())).toMatchObject({ enabled: false });
  });

  it("échec FCM, succès APNs : envoyée, l'iOS n'est pas renvoyé", async () => {
    fcmAnswer = { ok: false, status: 503, reason: "FCM:UNAVAILABLE", permanent: false };
    accountToken(IOS, "ios");
    accountToken(ANDROID, "android");
    await convocation();
    expect(row()).toMatchObject({ status: "sent", devices_sent: 1, last_error: "FCM:UNAVAILABLE" });
    await processOutbox(db(), { now: later() });
    expect(apns).toHaveLength(1);
    expect(fcm).toHaveLength(1);
  });

  it("échec APNs, succès FCM : envoyée, l'Android n'est pas renvoyé", async () => {
    apnsAnswer = { ok: false, status: 503, reason: "ServiceUnavailable", permanent: false };
    accountToken(IOS, "ios");
    accountToken(ANDROID, "android");
    await convocation();
    expect(row()).toMatchObject({ status: "sent", devices_sent: 1 });
    await processOutbox(db(), { now: later() });
    expect(apns).toHaveLength(1);
    expect(fcm).toHaveLength(1);
  });

  it("Android seul, échec passager : réessai par l'outbox", async () => {
    fcmAnswer = { ok: false, status: 429, reason: "FCM:QUOTA_EXCEEDED", permanent: false };
    accountToken(ANDROID, "android");
    await convocation();
    expect(row()).toMatchObject({ status: "pending", attempts: 1, last_error: "FCM:QUOTA_EXCEEDED" });
    fcmAnswer = { ok: true };
    expect(await processOutbox(db(), { now: later() })).toMatchObject({ sent: 1 });
    expect(fcm).toHaveLength(2);
  });

  it("retry: false : ni révocation, ni réessai, raison écrite dans last_error", async () => {
    fcmAnswer = { ok: false, status: 400, reason: "FCM:INVALID_ARGUMENT", permanent: false, retry: false };
    accountToken(ANDROID, "android");
    await convocation();
    expect(row()).toMatchObject({ status: "sent", attempts: 1, devices_sent: 0, last_error: "FCM:INVALID_ARGUMENT" });
    await processOutbox(db(), { now: later() });
    expect(fcm).toHaveLength(1);
    expect(allTokens()[0]?.revoked_at).toBeNull();
  });

  it.each([
    ["account_push_tokens", accountToken, () => state.accountPushTokens],
    ["device_push_tokens", deviceToken, () => state.devicePushTokens],
  ] as const)("UNREGISTERED : jeton révoqué dans %s, casse exacte", async (_table, register, rows) => {
    fcmAnswer = { ok: false, status: 404, reason: "FCM:UNREGISTERED", permanent: true };
    register(ANDROID, "android");
    await convocation();
    expect(rows()[0]).toMatchObject({ token: ANDROID, revoked_reason: "FCM:UNREGISTERED" });
    expect(rows()[0]?.revoked_at).not.toBeNull();
  });
});

describe("même contenu qu'APNs", () => {
  it.each(["CONVOCATION_NEW", "MATCH_CANCELLED", "TABLE_REMINDER", "DEROGATION_MESSAGE", "ACCESS_REQUEST"] as const)("%s : même titre, corps, path et clé", async (kind) => {
    accountToken(IOS, "ios");
    accountToken(ANDROID, "android");
    await convocation(kind, `cle:${kind}`);
    expect(fcm[0]?.message).toEqual(apns[0]?.message);
    expect(fcm[0]?.message).toMatchObject({ title: `Titre ${kind}`, body: `Corps ${kind}`, path: "/public/club-a/matchs/m1", collapseId: `cle:${kind}` });
  });
});

describe("Android par groupes de 10", () => {
  const phones = (count: number) => {
    for (let i = 0; i < count; i += 1) accountToken(`fcm-test-token-${i}`, "android");
  };

  it("au plus 10 envois simultanés, tous traités", async () => {
    let running = 0;
    let peak = 0;
    let total = 0;
    setFcmSenderFactoryForTests(() => ({
      send: async () => {
        total += 1;
        peak = Math.max(peak, ++running);
        await new Promise((resolve) => setTimeout(resolve, 1));
        running -= 1;
        return { ok: true };
      },
      close: () => {},
    }));
    phones(23);
    await convocation();
    expect({ peak, total }).toEqual({ peak: 10, total: 23 });
    expect(row()).toMatchObject({ status: "sent", devices_sent: 23 });
  });

  it("un seul échange OAuth pour un groupe", async () => {
    const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const config = { projectId: "projet-test", clientEmail: "push@projet-test.example.test", privateKey };
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ access_token: "access-test-token", expires_in: 3600 }), { status: 200 });
    }) as typeof fetch;
    const tokens = createFcmAccessTokenProvider(config, { fetch: fetchImpl });
    setFcmSenderFactoryForTests(() => createFcmSender(config, { fetch: fetchImpl, tokens }));
    phones(10);
    await convocation();
    expect(urls.filter((u) => u === "https://oauth2.googleapis.com/token")).toHaveLength(1);
    expect(urls.filter((u) => u.endsWith("messages:send"))).toHaveLength(10);
  });
});
