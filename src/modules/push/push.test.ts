import { generateKeyPairSync, verify } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";
import { resetRateLimits } from "../../security/rate-limit.js";
import { apnsPayload, isPermanentFailure, providerToken, type PushMessage, type PushResult, type PushSender } from "./apns.js";
import { notify, OUTBOX_MAX_ATTEMPTS, processOutbox, pushTargets, setPushSenderFactoryForTests } from "./service.js";
import { notifyMatchChange, notifyMatchResult, notifyTrainingChange } from "./hooks.js";

/**
 * Notifications push (APNs simulé : AUCUN envoi réel dans ces tests).
 * Données fictives.
 */
let state: FakeClubSupabaseState;

vi.mock("../../db/client.js", () => ({
  createUserSupabaseClient: () => buildFakeClubSupabase(state),
  createServiceSupabaseClient: () => buildFakeClubSupabase(state),
  createAnonSupabaseClient: () => ({}),
}));

const { app } = await import("../../app.js");

const CLUB_A = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const CLUB_B = { ...CLUB_A, id: "bbbbbbbb-0000-0000-0000-000000000000", slug: "club-b", name: "Club B", ffbb_club_id: "B1" };
const U15 = "11111111-1111-4111-8111-000000000015";
const LINA = "44444444-4444-4444-8444-000000000001";
const HUGO = "44444444-4444-4444-8444-000000000002";
const EMMA = "44444444-4444-4444-8444-000000000003";
const DEVICE_1 = "a".repeat(64);
const DEVICE_2 = "b".repeat(64);

function lic(id: string, firstName: string): FakeLicencieRow {
  return { id, club_id: CLUB_A.id, first_name: firstName, last_name: "MARTIN", license_number: null, birth_date: "2012-01-01", email: null, phone: null, photo_url: null, active: true, team_id: U15 } as FakeLicencieRow;
}

const pub = (slug: string, path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  app.request(`/v1/public/clubs/${slug}${path}`, { method: init.method ?? "GET", headers: { "content-type": "application/json", ...(init.headers ?? {}) }, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

/** Expéditeur simulé : enregistre les envois, réponses programmables par jeton. */
function fakeSender(responses: Record<string, PushResult> = {}) {
  const sent: { token: string; environment: string; message: PushMessage }[] = [];
  const sender: PushSender = {
    send: async (token, environment, message) => {
      sent.push({ token, environment, message });
      return responses[token] ?? { ok: true };
    },
    close: () => {},
  };
  return { sent, sender, responses };
}

let apns: ReturnType<typeof fakeSender>;
const db = () => buildFakeClubSupabase(state);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-11T08:00:00.000Z"));
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB_A }, { ...CLUB_B }],
    teams: [{ id: U15, club_id: CLUB_A.id, name: "U15", sexe: "F", active: true }],
    licencies: [lic(LINA, "Lina"), lic(HUGO, "Hugo"), lic(EMMA, "Emma")],
  });
  state.publicTokens = (
    [
      ["lina", LINA],
      ["hugo", HUGO],
      ["emma", EMMA],
    ] as const
  ).map(([k, id]) => ({ id: `tok-${k}`, club_id: CLUB_A.id, licencie_id: id, token_hash: hashPublicToken(`token-${k}-0000`), token_ciphertext: null, email: `${k}@example.test`, created_at: "2026-10-01T00:00:00Z", revoked_at: null, revoked_by: null }));
  apns = fakeSender();
  setPushSenderFactoryForTests(() => apns.sender);
  resetRateLimits();
});
afterEach(() => vi.useRealTimers());

async function device(tokens: string[], pushToken?: string, environment: "development" | "production" = "production") {
  const res = await pub("club-a", "/auth/device-sessions", { method: "POST", body: { tokens, platform: "ios" } });
  expect(res.status).toBe(201);
  const { sessionSecret } = (await res.json()) as { sessionSecret: string };
  if (pushToken) {
    const put = await pub("club-a", "/auth/session/push-token", { method: "PUT", headers: bearer(sessionSecret), body: { token: pushToken, environment, appVersion: "1.0.0" } });
    expect(put.status).toBe(204);
  }
  return sessionSecret;
}

const convocation = (licencieIds: string[], dedupeKey = "convocation:c1:r1") =>
  notify(db(), { clubId: CLUB_A.id, kind: "CONVOCATION_NEW", dedupeKey, licencieIds, title: "Nouvelle convocation", body: "Tu es convoqué pour un prochain match. Confirme ta présence.", path: (slug) => `/public/${slug}/matchs/m1#convocation` });

describe("jeton push (PUT / DELETE …/auth/session/push-token)", () => {
  it("session d'appareil obligatoire ; jeton APNs validé", async () => {
    expect((await pub("club-a", "/auth/session/push-token", { method: "PUT", body: { token: DEVICE_1, environment: "production" } })).status).toBe(401);
    const secret = await device(["token-lina-0000"]);
    const bad = await pub("club-a", "/auth/session/push-token", { method: "PUT", headers: bearer(secret), body: { token: "pas-un-jeton", environment: "production" } });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(bad.status).toBeLessThan(500);
    expect(state.devicePushTokens).toHaveLength(0);
  });

  it("un jeton par session (ré-enregistrement = mise à jour) ; DELETE coupe les notifications", async () => {
    const secret = await device(["token-lina-0000"], DEVICE_1, "development");
    await pub("club-a", "/auth/session/push-token", { method: "PUT", headers: bearer(secret), body: { token: DEVICE_2, environment: "production" } });
    expect(state.devicePushTokens).toHaveLength(1);
    expect(state.devicePushTokens[0]).toMatchObject({ token: DEVICE_2, environment: "production", revoked_at: null });
    expect((await pub("club-a", "/auth/session/push-token", { method: "DELETE", headers: bearer(secret) })).status).toBe(204);
    expect(await pushTargets(db(), CLUB_A.id, [LINA])).toEqual([]);
  });
});

describe("notification de test (POST …/auth/session/push-test)", () => {
  it("cet iPhone seulement, jamais l'équipe ; sans clé APNs : not_configured", async () => {
    expect((await pub("club-a", "/auth/session/push-test", { method: "POST" })).status).toBe(401);
    const secret = await device(["token-lina-0000"]);
    const none = await pub("club-a", "/auth/session/push-test", { method: "POST", headers: bearer(secret) });
    expect(await none.json()).toEqual({ status: "no_token", reason: null });
    await pub("club-a", "/auth/session/push-token", { method: "PUT", headers: bearer(secret), body: { token: DEVICE_2, environment: "production" } });
    // Un autre iPhone de la même famille ne reçoit PAS le test.
    await device(["token-lina-0000"], DEVICE_1, "production");
    const ok = await pub("club-a", "/auth/session/push-test", { method: "POST", headers: bearer(secret) });
    expect(await ok.json()).toEqual({ status: "sent", reason: null });
    expect(apns.sent.map((s) => s.token)).toEqual([DEVICE_2]);
    expect(apns.sent[0]!.message.path).toBe("/public/club-a/accueil");
    expect(state.notificationOutbox).toHaveLength(0);
    setPushSenderFactoryForTests(() => null);
    const off = await pub("club-a", "/auth/session/push-test", { method: "POST", headers: bearer(secret) });
    expect(await off.json()).toEqual({ status: "not_configured", reason: null });
  });
});

describe("destinataires", () => {
  it("un appareil avec deux enfants convoqués : UNE notification", async () => {
    await device(["token-lina-0000", "token-hugo-0000"], DEVICE_1);
    await device(["token-emma-0000"], DEVICE_2);
    await convocation([LINA, HUGO]);
    expect(apns.sent.map((s) => s.token)).toEqual([DEVICE_1]);
    expect(apns.sent[0]!.message).toMatchObject({ path: "/public/club-a/matchs/m1#convocation", threadId: "CONVOCATION_NEW" });
    expect(state.notificationOutbox[0]).toMatchObject({ status: "sent", devices_sent: 1 });
  });

  it("déconnexion, lien réinitialisé par un admin, session expirée : plus rien", async () => {
    const lina = await device(["token-lina-0000"], DEVICE_1);
    await device(["token-hugo-0000"], DEVICE_2);
    await pub("club-a", "/auth/session", { method: "DELETE", headers: bearer(lina) });
    state.publicTokens.find((t) => t.id === "tok-hugo")!.revoked_at = "2026-10-11T07:00:00Z";
    await convocation([LINA, HUGO]);
    expect(apns.sent).toHaveLength(0);

    state.publicTokens.find((t) => t.id === "tok-hugo")!.revoked_at = null;
    for (const s of state.deviceSessions) s.expires_at = "2026-10-10T00:00:00Z";
    await convocation([HUGO], "convocation:c1:r2");
    expect(apns.sent).toHaveLength(0);
  });

  it("jamais l'appareil d'un autre club", async () => {
    await device(["token-lina-0000"], DEVICE_1);
    await notify(db(), { clubId: CLUB_B.id, kind: "CONVOCATION_NEW", dedupeKey: "b:1", licencieIds: [LINA], title: "t", body: "b", path: (s) => `/public/${s}/accueil` });
    expect(apns.sent).toHaveLength(0);
  });

  it("idempotence : la même clé n'envoie qu'une fois", async () => {
    await device(["token-lina-0000"], DEVICE_1);
    await convocation([LINA]);
    await convocation([LINA]);
    expect(apns.sent).toHaveLength(1);
    expect(state.notificationOutbox).toHaveLength(1);
  });

  it("push non configuré (pas de clé APNs) : rien n'est mis en file", async () => {
    setPushSenderFactoryForTests(() => null);
    await device(["token-lina-0000"], DEVICE_1);
    await convocation([LINA]);
    expect(state.notificationOutbox).toHaveLength(0);
    expect(await processOutbox(db())).toMatchObject({ enabled: false });
  });
});

describe("worker local (PUSH_QUEUE_ONLY)", () => {
  afterEach(() => {
    delete process.env.PUSH_QUEUE_ONLY;
  });

  it("met en file sans rien envoyer ; le cron Vercel envoie ensuite", async () => {
    await device(["token-lina-0000"], DEVICE_1);
    process.env.PUSH_QUEUE_ONLY = "1";
    await convocation([LINA]);
    expect(apns.sent).toHaveLength(0);
    expect(state.notificationOutbox[0]).toMatchObject({ status: "pending", attempts: 0 });

    delete process.env.PUSH_QUEUE_ONLY;
    expect(await processOutbox(db(), { now: new Date(Date.now() + 1000) })).toMatchObject({ sent: 1 });
    expect(apns.sent).toHaveLength(1);
  });
});

describe("échecs APNs", () => {
  it("jeton invalide (410 / Unregistered) : révoqué, jamais réessayé", async () => {
    await device(["token-lina-0000"], DEVICE_1);
    apns.responses[DEVICE_1] = { ok: false, status: 410, reason: "Unregistered", permanent: true };
    await convocation([LINA]);
    expect(state.devicePushTokens[0]).toMatchObject({ revoked_reason: "Unregistered" });
    expect(state.notificationOutbox[0]).toMatchObject({ status: "sent", devices_sent: 0 });
  });

  it("échec passager : nouvel essai par le cron, puis abandon après 5 essais", async () => {
    await device(["token-lina-0000"], DEVICE_1);
    apns.responses[DEVICE_1] = { ok: false, status: 503, reason: "ServiceUnavailable", permanent: false };
    await convocation([LINA]);
    expect(state.notificationOutbox[0]).toMatchObject({ status: "pending", attempts: 1, last_error: "ServiceUnavailable" });

    // Pas encore dû : rien.
    expect(await processOutbox(db())).toMatchObject({ retried: 0, sent: 0 });
    for (let i = 2; i <= OUTBOX_MAX_ATTEMPTS; i += 1) {
      vi.setSystemTime(new Date(Date.now() + 20 * 60_000));
      await processOutbox(db(), { now: new Date() });
    }
    expect(state.notificationOutbox[0]).toMatchObject({ status: "failed", attempts: OUTBOX_MAX_ATTEMPTS });
  });

  it("le cron rattrape un envoi en attente, et expire après 24 h", async () => {
    await device(["token-lina-0000"], DEVICE_1);
    apns.responses[DEVICE_1] = { ok: false, status: 500, reason: "InternalServerError", permanent: false };
    await convocation([LINA]);
    delete apns.responses[DEVICE_1];
    vi.setSystemTime(new Date(Date.now() + 2 * 60_000));
    expect(await processOutbox(db(), { now: new Date() })).toMatchObject({ sent: 1 });

    await convocation([LINA], "convocation:c1:r9");
    const late = state.notificationOutbox.find((r) => r.dedupe_key === "convocation:c1:r9")!;
    Object.assign(late, { status: "pending", created_at: "2026-10-01T00:00:00Z", next_attempt_at: "2026-10-01T00:00:00Z" });
    expect(await processOutbox(db(), { now: new Date() })).toMatchObject({ expired: 1 });
  });
});

describe("déclencheurs", () => {
  it("synchro FFBB : match déplacé → « Match modifié » ; score seul → rien ; annulé → « Match annulé »", async () => {
    await device(["token-lina-0000"], DEVICE_1);
    const base = { clubId: CLUB_A.id, matchId: "m1", teamId: U15, matchDatetime: "2026-10-18T14:00:00Z", status: "scheduled", syncRunId: "run-1" };
    await notifyMatchChange(db(), { ...base, diffs: [{ field: "score_home", newValue: "60" }] });
    expect(apns.sent).toHaveLength(0);
    await notifyMatchChange(db(), { ...base, diffs: [{ field: "match_datetime", newValue: "2026-10-18T14:00:00Z" }] });
    await notifyMatchChange(db(), { ...base, syncRunId: "run-2", status: "cancelled", diffs: [{ field: "status", newValue: "cancelled" }] });
    expect(apns.sent.map((s) => s.message.title)).toEqual(["Match modifié", "Match annulé"]);
    expect(apns.sent[0]!.message.path).toBe("/public/club-a/matchs/m1");
  });

  it("match reporté → « Match reporté »", async () => {
    await device(["token-lina-0000"], DEVICE_1);
    const base = { clubId: CLUB_A.id, matchId: "m1", teamId: U15, matchDatetime: "2026-10-18T14:00:00Z", status: "postponed", syncRunId: "run-1" };
    await notifyMatchChange(db(), { ...base, diffs: [{ field: "status", newValue: "postponed" }] });
    expect(apns.sent.map((s) => s.message.title)).toEqual(["Match reporté"]);
  });

  it("même changement notifié deux fois (même synchro) → une seule entrée en file", async () => {
    await device(["token-lina-0000"], DEVICE_1);
    const input = { clubId: CLUB_A.id, matchId: "m1", teamId: U15, matchDatetime: "2026-10-18T14:00:00Z", status: "scheduled", syncRunId: "run-1", diffs: [{ field: "match_datetime", newValue: "2026-10-18T14:00:00Z" }] };
    await notifyMatchChange(db(), input);
    await notifyMatchChange(db(), input);
    expect(state.notificationOutbox.filter((r) => r.kind === "MATCH_CHANGED")).toHaveLength(1);
    expect(apns.sent).toHaveLength(1);
  });

  describe("message détaillé", () => {
    // 28 mars 2027 : passage à l'heure d'été (UTC+2) — 11:00 UTC = 13:00 à Paris.
    const SUNDAY = "2027-03-28T11:00:00Z";
    const seedMatch = (overrides: Record<string, unknown> = {}) => {
      state.matches.push({ id: "m1", club_id: CLUB_A.id, numero: null, journee: null, match_datetime: SUNDAY, is_home: true, opponent_name: "BASKET XYZ", venue_raw_label: "Gymnase A", score_home: null, score_away: null, status: "scheduled", emarque_status: "not_applicable", team_id: U15, ...overrides });
    };
    const base = { clubId: CLUB_A.id, matchId: "m1", teamId: U15, matchDatetime: SUNDAY, status: "scheduled", syncRunId: "run-1" };

    it("forfait → « Match forfait », corps avec la date du match", async () => {
      await device(["token-lina-0000"], DEVICE_1);
      seedMatch({ status: "forfeit" });
      await notifyMatchChange(db(), { ...base, status: "forfeit", diffs: [{ field: "status", newValue: "forfeit" }] });
      expect(apns.sent.map((s) => [s.message.title, s.message.body])).toEqual([["Match forfait", "U15 (F) vs BASKET XYZ du dim. 28 mars à 13:00"]]);
    });

    it("date déplacée → équipe, adversaire, nouvelle date au fuseau du club, salle", async () => {
      await device(["token-lina-0000"], DEVICE_1);
      seedMatch();
      await notifyMatchChange(db(), { ...base, diffs: [{ field: "match_datetime", oldValue: "2027-03-28T09:00:00Z", newValue: SUNDAY }] });
      expect(apns.sent[0]!.message).toMatchObject({ title: "Match modifié", body: "U15 (F) vs BASKET XYZ : dim. 28 mars à 13:00, Gymnase A" });
    });

    it("salle seule → nouvelle salle, date inchangée", async () => {
      await device(["token-lina-0000"], DEVICE_1);
      seedMatch({ venue_raw_label: "Gymnase B" });
      await notifyMatchChange(db(), { ...base, diffs: [{ field: "venue_raw_label", oldValue: "Gymnase A", newValue: "Gymnase B" }] });
      expect(apns.sent[0]!.message.body).toBe("U15 (F) vs BASKET XYZ : dim. 28 mars à 13:00, Gymnase B");
    });

    it("annulé / reporté → date initiale du match", async () => {
      await device(["token-lina-0000"], DEVICE_1);
      seedMatch({ status: "cancelled" });
      await notifyMatchChange(db(), { ...base, status: "cancelled", diffs: [{ field: "status", oldValue: "scheduled", newValue: "cancelled" }] });
      expect(apns.sent[0]!.message).toMatchObject({ title: "Match annulé", body: "U15 (F) vs BASKET XYZ du dim. 28 mars à 13:00" });
      await notifyMatchChange(db(), { ...base, syncRunId: "run-2", status: "postponed", diffs: [{ field: "status", oldValue: "scheduled", newValue: "postponed" }, { field: "match_datetime", oldValue: SUNDAY, newValue: "2027-04-04T10:00:00Z" }], matchDatetime: "2027-04-04T10:00:00Z" });
      expect(apns.sent[1]!.message).toMatchObject({ title: "Match reporté", body: "U15 (F) vs BASKET XYZ du dim. 28 mars à 13:00" });
    });

    it("adversaire ou salle inconnus : omis, sans « null » ni « undefined »", async () => {
      await device(["token-lina-0000"], DEVICE_1);
      seedMatch({ opponent_name: null, venue_raw_label: null });
      await notifyMatchChange(db(), { ...base, diffs: [{ field: "match_datetime", newValue: SUNDAY }] });
      await notifyMatchChange(db(), { ...base, syncRunId: "run-2", status: "cancelled", diffs: [{ field: "status", newValue: "cancelled" }] });
      expect(apns.sent.map((s) => s.message.body)).toEqual(["U15 (F) : dim. 28 mars à 13:00", "U15 (F) du dim. 28 mars à 13:00"]);
      for (const { message } of apns.sent) expect(`${message.title} ${message.body}`).not.toMatch(/null|undefined/);
    });

    it("heure d'hiver : 13:00 à Paris le 17 janvier = 12:00 UTC", async () => {
      await device(["token-lina-0000"], DEVICE_1);
      seedMatch({ match_datetime: "2027-01-17T12:00:00Z" });
      await notifyMatchChange(db(), { ...base, matchDatetime: "2027-01-17T12:00:00Z", diffs: [{ field: "match_datetime", newValue: "2027-01-17T12:00:00Z" }] });
      expect(apns.sent[0]!.message.body).toContain("dim. 17 janv. à 13:00");
    });

    it("aucune donnée de personne dans le titre ni le corps", async () => {
      await device(["token-lina-0000"], DEVICE_1);
      state.licencies.find((l) => l.id === LINA)!.email = "lina.martin@example.test";
      state.licencies.find((l) => l.id === LINA)!.phone = "0612345678";
      seedMatch();
      await notifyMatchChange(db(), { ...base, diffs: [{ field: "match_datetime", newValue: SUNDAY }] });
      const text = apns.sent.map((s) => `${s.message.title} ${s.message.body}`).join(" ");
      for (const forbidden of ["Lina", "Hugo", "Emma", "MARTIN", "example.test", "0612345678"]) expect(text).not.toContain(forbidden);
    });

    describe("dédoublonnage par contenu du changement", () => {
      const move = (syncRunId: string, from: string | null, to: string) =>
        notifyMatchChange(db(), { ...base, syncRunId, matchDatetime: to, diffs: [{ field: "match_datetime", oldValue: from, newValue: to }] });
      const changes = () => state.notificationOutbox.filter((r) => r.kind === "MATCH_CHANGED");

      it("clé = match-change:{match}:{empreinte courte}, sans l'identifiant de synchro", async () => {
        await device(["token-lina-0000"], DEVICE_1);
        await move("run-1", "2027-03-28T09:00:00Z", SUNDAY);
        expect(changes()[0]!.dedupe_key).toMatch(/^match-change:m1:[0-9a-f]{12}$/);
        expect(String(changes()[0]!.dedupe_key)).not.toContain("run-1");
      });

      it("même changement vu par deux synchros → une seule entrée, un seul envoi", async () => {
        await device(["token-lina-0000"], DEVICE_1);
        await move("run-1", "2027-03-28T09:00:00Z", SUNDAY);
        await move("run-2", "2027-03-28T09:00:00Z", SUNDAY);
        expect(changes()).toHaveLength(1);
        expect(apns.sent).toHaveLength(1);
      });

      it("A→B puis B→C → deux entrées", async () => {
        await device(["token-lina-0000"], DEVICE_1);
        await move("run-1", "2027-03-28T09:00:00Z", SUNDAY);
        await move("run-2", SUNDAY, "2027-03-28T12:00:00Z");
        expect(changes()).toHaveLength(2);
        expect(apns.sent).toHaveLength(2);
      });

      it("FFBB A→B puis FBI B→C sur le même match → deux entrées", async () => {
        await device(["token-lina-0000"], DEVICE_1);
        await move("run-1", "2027-03-28T09:00:00Z", SUNDAY);
        await notifyMatchChange(db(), { ...base, syncRunId: "fbi", matchDatetime: "2027-03-28T12:00:00Z", diffs: [{ field: "match_datetime", oldValue: "28/03/2027 13:00", newValue: "28/03/2027 14:00" }] });
        expect(changes()).toHaveLength(2);
      });

      it("l'ordre des diffs ne change pas l'empreinte", async () => {
        await device(["token-lina-0000"], DEVICE_1);
        const diffs = [{ field: "match_datetime", oldValue: "a", newValue: SUNDAY }, { field: "venue_raw_label", oldValue: "X", newValue: "Y" }];
        await notifyMatchChange(db(), { ...base, syncRunId: "run-1", diffs });
        await notifyMatchChange(db(), { ...base, syncRunId: "run-2", diffs: [...diffs].reverse() });
        expect(changes()).toHaveLength(1);
      });

      it("une entrée à l'ancien format (match:{id}:{synchro}) ne gêne pas", async () => {
        await device(["token-lina-0000"], DEVICE_1);
        state.notificationOutbox.push({ id: "old", club_id: CLUB_A.id, kind: "MATCH_CHANGED", dedupe_key: "match:m1:run-1", licencie_ids: [LINA], title: "Match modifié", body: "ancien", path: "/x", status: "sent", attempts: 1 });
        await move("run-1", "2027-03-28T09:00:00Z", SUNDAY);
        expect(changes()).toHaveLength(2);
        expect(apns.sent).toHaveLength(1);
      });
    });

    it("worker local (PUSH_QUEUE_ONLY=1) : le changement est mis en file, jamais envoyé d'ici", async () => {
      await device(["token-lina-0000"], DEVICE_1);
      vi.stubEnv("PUSH_QUEUE_ONLY", "1");
      try {
        await notifyMatchChange(db(), { ...base, diffs: [{ field: "match_datetime", newValue: SUNDAY }] });
      } finally {
        vi.unstubAllEnvs();
      }
      expect(apns.sent).toHaveLength(0);
      expect(state.notificationOutbox).toEqual([expect.objectContaining({ kind: "MATCH_CHANGED", status: "pending", attempts: 0 })]);
      // Le cron Vercel `/internal/cron/push` l'envoie ensuite.
      expect(await processOutbox(db(), { now: new Date() })).toMatchObject({ sent: 1 });
      expect(apns.sent).toHaveLength(1);
    });

    describe("destinataires", () => {
      const COACH = "44444444-4444-4444-8444-0000000000c1";
      const COACH_OTHER = "44444444-4444-4444-8444-0000000000c2";
      const STAFF = "44444444-4444-4444-8444-0000000000a1";
      const TABLE = "44444444-4444-4444-8444-0000000000b1";
      const TOKEN_OF = (key: string) => Buffer.from(key).toString("hex").padEnd(64, "0");

      /** Licencié hors équipe (équipe `null`) avec son lien personnel et un appareil. */
      async function outsider(id: string, key: string, extra: Record<string, unknown>) {
        state.licencies.push({ ...lic(id, key), team_id: null, ...extra } as FakeLicencieRow);
        state.publicTokens.push({ id: `tok-${key}`, club_id: CLUB_A.id, licencie_id: id, token_hash: hashPublicToken(`token-${key}-0000`), token_ciphertext: null, email: `${key}@example.test`, created_at: "2026-10-01T00:00:00Z", revoked_at: null, revoked_by: null } as never);
        await device([`token-${key}-0000`], TOKEN_OF(key));
      }
      const change = () => notifyMatchChange(db(), { clubId: CLUB_A.id, matchId: "m1", teamId: U15, matchDatetime: SUNDAY, status: "scheduled", syncRunId: "run-1", diffs: [{ field: "match_datetime", newValue: SUNDAY }] });
      const recipients = () => apns.sent.map((s) => s.token).sort();

      it("coach non joueur de l'équipe (équipe cochée) → reçoit", async () => {
        await outsider(COACH, "coach", { public_coach: true, coached_team_ids: [U15] });
        await change();
        expect(recipients()).toEqual([TOKEN_OF("coach")]);
      });

      it("licencié affecté à la table de marque du match → reçoit ; pour un autre match → non", async () => {
        await outsider(TABLE, "table", {});
        state.tableAssignments.push({ id: "t1", club_id: CLUB_A.id, match_id: "m1", licencie_id: TABLE, role: "SCORER", created_by: null });
        await change();
        expect(recipients()).toEqual([TOKEN_OF("table")]);
        state.tableAssignments[0]!.match_id = "autre-match";
        apns.sent.length = 0;
        await notifyMatchChange(db(), { clubId: CLUB_A.id, matchId: "m1", teamId: U15, matchDatetime: SUNDAY, status: "scheduled", syncRunId: "run-2", diffs: [{ field: "match_datetime", newValue: "2027-03-28T10:00:00Z" }] });
        expect(recipients()).toEqual([]);
      });

      it("admin ou coordinateur du club → reçoit", async () => {
        await outsider(STAFF, "staff", { public_admin: true });
        await change();
        expect(recipients()).toEqual([TOKEN_OF("staff")]);
      });

      it("coach d'une autre équipe → ne reçoit pas", async () => {
        await outsider(COACH_OTHER, "other", { public_coach: true, coached_team_ids: ["22222222-2222-4222-8222-000000000013"] });
        await change();
        expect(recipients()).toEqual([]);
      });

      it("joueur + coach + table de marque : une seule entrée par jeton", async () => {
        state.licencies.find((l) => l.id === LINA)!.public_coach = true;
        state.licencies.find((l) => l.id === LINA)!.coached_team_ids = [U15];
        state.tableAssignments.push({ id: "t1", club_id: CLUB_A.id, match_id: "m1", licencie_id: LINA, role: "SCORER", created_by: null });
        await device(["token-lina-0000"], DEVICE_1);
        await change();
        expect(apns.sent.map((s) => s.token)).toEqual([DEVICE_1]);
        expect(state.notificationOutbox.filter((r) => r.kind === "MATCH_CHANGED")).toHaveLength(1);
      });

      it("lien « request » : toujours rien", async () => {
        state.accountLinks.push({ id: "l1", club_id: CLUB_A.id, user_id: "tiers", licencie_id: LINA, status: "active", source: "request" });
        state.authSessions.push({ id: "s-tiers", user_id: "tiers", not_after: null });
        state.accountPushTokens.push({ id: "p-1", user_id: "tiers", club_id: CLUB_A.id, token: DEVICE_2, platform: "ios", environment: "production", auth_session_id: "s-tiers", last_seen_at: new Date().toISOString(), revoked_at: null });
        await change();
        expect(apns.sent).toEqual([]);
      });
    });

    it("score seul ou match passé déplacé : toujours rien", async () => {
      await device(["token-lina-0000"], DEVICE_1);
      seedMatch();
      await notifyMatchChange(db(), { ...base, diffs: [{ field: "score_home", newValue: "60" }] });
      await notifyMatchChange(db(), { ...base, matchDatetime: "2026-10-01T14:00:00Z", diffs: [{ field: "match_datetime", newValue: "2026-10-01T14:00:00Z" }] });
      expect(apns.sent).toHaveLength(0);
    });
  });

  it("synchro FFBB : premier score publié → « Résultat du match », une seule fois, vu depuis notre équipe", async () => {
    await device(["token-lina-0000"], DEVICE_1);
    const now = new Date("2026-10-18T18:00:00Z");
    const base = { clubId: CLUB_A.id, matchId: "m1", teamId: U15, isHome: false, matchDatetime: "2026-10-18T14:00:00Z", scoreHome: 60, scoreAway: 72 };
    const diffs = [{ field: "score_home", oldValue: null, newValue: "60" }, { field: "score_away", oldValue: null, newValue: "72" }];
    await notifyMatchResult(db(), { ...base, diffs }, now);
    await notifyMatchResult(db(), { ...base, diffs }, now);
    expect(apns.sent.map((s) => s.message)).toEqual([expect.objectContaining({ title: "Résultat du match", body: "Victoire 72-60. Retrouve le détail du match dans l'appli.", path: "/public/club-a/matchs/m1" })]);
  });

  it("score corrigé, score incomplet, vieux match ou équipe inconnue : rien", async () => {
    await device(["token-lina-0000"], DEVICE_1);
    const now = new Date("2026-10-18T18:00:00Z");
    const base = { clubId: CLUB_A.id, matchId: "m2", teamId: U15, isHome: true, matchDatetime: "2026-10-18T14:00:00Z", scoreHome: 60, scoreAway: 72 };
    const first = [{ field: "score_home", oldValue: null, newValue: "60" }];
    await notifyMatchResult(db(), { ...base, diffs: [{ field: "score_home", oldValue: "58", newValue: "60" }] }, now);
    await notifyMatchResult(db(), { ...base, scoreAway: null, diffs: first }, now);
    await notifyMatchResult(db(), { ...base, matchDatetime: "2026-10-01T14:00:00Z", diffs: first }, now);
    await notifyMatchResult(db(), { ...base, teamId: null, diffs: first }, now);
    expect(apns.sent).toHaveLength(0);
    await notifyMatchResult(db(), { ...base, diffs: first }, now);
    expect(apns.sent[0]!.message.body).toBe("Défaite 60-72. Retrouve le détail du match dans l'appli.");
  });

  it("match passé déplacé : rien", async () => {
    await device(["token-lina-0000"], DEVICE_1);
    await notifyMatchChange(db(), { clubId: CLUB_A.id, matchId: "m0", teamId: U15, matchDatetime: "2026-10-01T14:00:00Z", status: "scheduled", syncRunId: "r", diffs: [{ field: "match_datetime", newValue: "x" }] });
    expect(apns.sent).toHaveLength(0);
  });

  it("séance annulée : l'équipe est prévenue, chemin de la séance", async () => {
    await device(["token-lina-0000"], DEVICE_1);
    await notifyTrainingChange(db(), { clubId: CLUB_A.id, occurrence: { id: "o1", team_id: U15, starts_at: "2026-10-12T17:00:00Z" }, change: "cancelled" });
    expect(apns.sent[0]!.message).toMatchObject({ title: "Entraînement annulé", path: "/public/club-a/accueil#seance-o1" });
  });
});

describe("APNs (sans réseau)", () => {
  it("JWT fournisseur ES256 vérifiable, kid / iss / iat", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const jwt = providerToken({ teamId: "ABCDE12345", keyId: "KEY1234567" }, privateKey, 1_760_000_000);
    const [h, c, sig] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "ES256", kid: "KEY1234567" });
    expect(JSON.parse(Buffer.from(c!, "base64url").toString())).toEqual({ iss: "ABCDE12345", iat: 1_760_000_000 });
    expect(verify("sha256", Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(sig!, "base64url"))).toBe(true);
  });

  it("contenu : titre, phrase, chemin — rien d'autre", () => {
    expect(JSON.parse(apnsPayload({ title: "Nouvelle convocation", body: "Confirme ta présence.", path: "/public/x/matchs/m1#convocation", threadId: "CONVOCATION_NEW" }))).toEqual({
      aps: { alert: { title: "Nouvelle convocation", body: "Confirme ta présence." }, sound: "default", "thread-id": "CONVOCATION_NEW" },
      path: "/public/x/matchs/m1#convocation",
    });
    expect(isPermanentFailure(410, "")).toBe(true);
    expect(isPermanentFailure(400, "BadDeviceToken")).toBe(true);
    expect(isPermanentFailure(429, "TooManyRequests")).toBe(false);
  });
});
