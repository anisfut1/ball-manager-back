import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { resetRateLimits } from "../../security/rate-limit.js";
import { hashPublicToken } from "../public-tables/token.js";
import type { PushSender } from "./apns.js";

/** Enregistrement et retrait des jetons push selon la plateforme. Jetons factices. */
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
const { setPushSenderFactoryForTests } = await import("./service.js");

const CLUB = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const LINA = "44444444-4444-4444-8444-000000000001";
/** Hexadécimal en majuscules : montre quand les minuscules sont appliquées. */
const IOS = "A".repeat(64);
const ANDROID = "Fake_Android:Token-" + "Z".repeat(20);

let sent: string[];

const call = (path: string, method: string, secret: string, body?: unknown) =>
  app.request(`/v1/public/clubs/club-a${path}`, { method, headers: { "content-type": "application/json", authorization: `Bearer ${secret}` }, body: body === undefined ? undefined : JSON.stringify(body) });

async function deviceSession(): Promise<string> {
  const res = await app.request("/v1/public/clubs/club-a/auth/device-sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tokens: ["token-lina-0000"], platform: "ios" }) });
  expect(res.status).toBe(201);
  return ((await res.json()) as { sessionSecret: string }).sessionSecret;
}

beforeEach(() => {
  resetRateLimits();
  sent = [];
  const sender: PushSender = {
    send: async (token) => {
      sent.push(token);
      return { ok: true };
    },
    close: () => {},
  };
  setPushSenderFactoryForTests(() => sender);
  state = makeFakeClubSupabaseState({ clubs: [{ ...CLUB }], licencies: [{ id: LINA, club_id: CLUB.id, first_name: "Lina", last_name: "TEST", license_number: null, birth_date: "2012-01-01", email: null, phone: null, photo_url: null, active: true, team_id: null } as FakeLicencieRow] });
  state.publicTokens = [{ id: "tok-lina", club_id: CLUB.id, licencie_id: LINA, token_hash: hashPublicToken("token-lina-0000"), token_ciphertext: null, email: "lina@example.test", created_at: "2026-10-01T00:00:00Z", revoked_at: null, revoked_by: null }] as never;
});

const surfaces = [
  { name: "lien personnel", path: "/auth/session/push-token", rows: () => state.devicePushTokens, secret: deviceSession },
  { name: "compte", path: "/account/push-token", rows: () => state.accountPushTokens, secret: async () => "fake-access-token" },
];

describe.each(surfaces)("enregistrement ($name)", ({ path, rows, secret }) => {
  const put = async (body: unknown) => call(path, "PUT", await secret(), body);

  it("sans platform : iOS, en minuscules (app iOS publiée)", async () => {
    expect((await put({ token: IOS, environment: "development" })).status).toBe(204);
    expect(rows()).toEqual([expect.objectContaining({ token: IOS.toLowerCase(), platform: "ios", environment: "development" })]);
  });

  it("android : casse conservée, environnement écrit en production", async () => {
    expect((await put({ token: ANDROID, platform: "android" })).status).toBe(204);
    expect(rows()).toEqual([expect.objectContaining({ token: ANDROID, platform: "android", environment: "production" })]);
  });

  it("android : l'environnement fourni est ignoré", async () => {
    expect((await put({ token: ANDROID, platform: "android", environment: "development" })).status).toBe(204);
    expect(rows()).toEqual([expect.objectContaining({ environment: "production" })]);
  });

  it("hexadécimal annoncé android : stocké tel quel", async () => {
    expect((await put({ token: IOS, platform: "android" })).status).toBe(204);
    expect(rows()).toEqual([expect.objectContaining({ token: IOS, platform: "android" })]);
  });

  it.each([20, 1024])("android : %i caractères acceptés", async (length) => {
    expect((await put({ token: "a".repeat(length), platform: "android" })).status).toBe(204);
  });

  it.each([
    ["19 caractères", "a".repeat(19)],
    ["1025 caractères", "a".repeat(1025)],
    ["un espace", `${ANDROID} x`],
    ["une barre oblique", `${ANDROID}/x`],
    ["un point", `${ANDROID}.x`],
  ])("android refusé : %s", async (_label, token) => {
    expect((await put({ token, platform: "android" })).status).toBe(400);
    expect(rows()).toHaveLength(0);
  });

  it.each([
    ["un jeton Android sans platform", { token: ANDROID, environment: "production" }],
    ["environment absent en iOS", { token: IOS }],
    ["environment absent avec platform ios", { token: IOS, platform: "ios" }],
    ["une plateforme inconnue", { token: IOS, platform: "web", environment: "production" }],
  ])("refusé : %s", async (_label, body) => {
    expect((await put(body)).status).toBe(400);
    expect(rows()).toHaveLength(0);
  });
});

describe("contrat compte strict", () => {
  it("un champ inconnu reste refusé, à l'enregistrement comme au retrait", async () => {
    expect((await call("/account/push-token", "PUT", "fake", { token: ANDROID, platform: "android", extra: 1 })).status).toBe(400);
    expect((await call("/account/push-token/remove", "POST", "fake", { token: ANDROID, platform: "android", extra: 1 })).status).toBe(400);
    expect(state.accountPushTokens).toHaveLength(0);
  });
});

describe("retrait", () => {
  const register = (body: unknown) => call("/account/push-token", "PUT", "fake", body);
  const remove = (body: unknown) => call("/account/push-token/remove", "POST", "fake", body);

  it("compte iOS : le jeton est retrouvé quelle que soit la casse envoyée", async () => {
    await register({ token: IOS, environment: "production" });
    expect((await remove({ token: IOS })).status).toBe(204);
    expect(state.accountPushTokens[0]!.revoked_at).not.toBeNull();
  });

  it("compte Android : casse exacte seulement", async () => {
    await register({ token: ANDROID, platform: "android" });
    expect((await remove({ token: ANDROID.toLowerCase(), platform: "android" })).status).toBe(204);
    expect(state.accountPushTokens[0]!.revoked_at).toBeNull();
    expect((await remove({ token: ANDROID, platform: "android" })).status).toBe(204);
    expect(state.accountPushTokens[0]!.revoked_at).not.toBeNull();
  });

  it("lien personnel Android : DELETE, sans corps, retire le jeton", async () => {
    const secret = await deviceSession();
    expect((await call("/auth/session/push-token", "PUT", secret, { token: ANDROID, platform: "android" })).status).toBe(204);
    expect((await call("/auth/session/push-token", "DELETE", secret)).status).toBe(204);
    expect(state.devicePushTokens[0]!.revoked_at).not.toBeNull();
  });
});

describe("notification de test iOS", () => {
  it("compte : jeton envoyé en majuscules, retrouvé et envoyé à APNs en minuscules", async () => {
    await call("/account/push-token", "PUT", "fake", { token: IOS, environment: "production" });
    const res = await call("/account/push-test", "POST", "fake", { token: IOS });
    expect(await res.json()).toMatchObject({ status: "sent" });
    expect(sent).toEqual([IOS.toLowerCase()]);
  });
});
