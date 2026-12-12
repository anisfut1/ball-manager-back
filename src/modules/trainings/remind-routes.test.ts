import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";
import { setPushSenderFactoryForTests } from "../push/service.js";

/** Relance manuelle des joueurs sans réponse à un entraînement. Données fictives. */
let state: FakeClubSupabaseState;
let currentUserId = "coach-u15";

vi.mock("../../auth/jwt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/jwt.js")>();
  return { ...actual, verifyAccessToken: vi.fn(async () => ({ id: currentUserId, email: `${currentUserId}@example.test` })) };
});
vi.mock("../../db/client.js", () => ({
  createUserSupabaseClient: () => buildFakeClubSupabase(state),
  createServiceSupabaseClient: () => buildFakeClubSupabase(state),
  createAnonSupabaseClient: () => ({}),
}));

const { app } = await import("../../app.js");

const CLUB_A = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const U15F = "11111111-1111-4111-8111-000000000015";
const U11M = "11111111-1111-4111-8111-000000000011";
const OCC = "33333333-3333-4333-8333-000000000001"; // demain 19:00
const FAR = "33333333-3333-4333-8333-000000000002"; // dans 4 jours
const CANCELLED = "33333333-3333-4333-8333-000000000003";
const PAST = "33333333-3333-4333-8333-000000000004";
const OTHER_TEAM = "33333333-3333-4333-8333-000000000005";
const NOW = new Date("2026-10-05T08:00:00.000Z"); // lundi
const H = 3_600_000;
const at = (hours: number) => new Date(NOW.getTime() + hours * H);

const lic = (id: string, firstName: string, teamId: string | null, extra: Partial<FakeLicencieRow> & Record<string, unknown> = {}): FakeLicencieRow =>
  ({ id, club_id: CLUB_A.id, first_name: firstName, last_name: "MARTIN", license_number: "LIC-SENTINELLE", birth_date: null, email: "fuite@example.test", phone: "0600000000", photo_url: null, active: true, team_id: teamId, ...extra }) as FakeLicencieRow;

const club = (path: string, init: { method?: string; body?: unknown } = {}) =>
  app.request(`/v1/clubs/${CLUB_A.id}/team-life${path}`, { method: init.method ?? "POST", headers: { authorization: "Bearer t", "content-type": "application/json" }, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
const pub = (path: string, token: string, body: unknown = {}) =>
  app.request(`/v1/public/clubs/club-a/team-life${path}`, { method: "POST", headers: { "content-type": "application/json", "x-personal-link-token": token }, body: JSON.stringify(body) });
const json = async <T>(res: Response) => (await res.json()) as T;
const outbox = () => state.notificationOutbox as { kind: string; dedupe_key: string; licencie_ids: string[]; title: string; body: string; path: string }[];
const occurrence = (id: string, teamId: string, startsAt: Date, extra: Record<string, unknown> = {}) => ({ id, club_id: CLUB_A.id, team_id: teamId, starts_at: startsAt.toISOString(), ends_at: new Date(startsAt.getTime() + 1.5 * H).toISOString(), status: "scheduled", ...extra });

type Result = { reminded: number; reminders: { used: number; max: number; nextAllowedAt: string | null; history: { id: string; at: string; automatic: boolean; by: { kind: string; firstName: string | null } | null; count: number; message: string | null }[] } };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  currentUserId = "coach-u15";
  setPushSenderFactoryForTests(() => ({ send: async () => ({ ok: true }), close: () => {} }));
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB_A }],
    teams: [
      { id: U15F, club_id: CLUB_A.id, name: "U15", sexe: "F", active: true },
      { id: U11M, club_id: CLUB_A.id, name: "U11", sexe: "M", active: true },
    ],
    memberships: [
      { id: "m-coach15", club_id: CLUB_A.id, user_id: "coach-u15", status: "active" },
      { id: "m-coach11", club_id: CLUB_A.id, user_id: "coach-u11", status: "active" },
      { id: "m-joueur", club_id: CLUB_A.id, user_id: "joueur", status: "active" },
      { id: "m-admin", club_id: CLUB_A.id, user_id: "admin", status: "active" },
    ],
    roles: [
      { membership_id: "m-coach15", role: "coach", scope_team_id: U15F },
      { membership_id: "m-coach11", role: "coach", scope_team_id: U11M },
      { membership_id: "m-joueur", role: "joueur", scope_team_id: null },
      { membership_id: "m-admin", role: "club_admin", scope_team_id: null },
    ],
    licencies: [
      lic("lina", "Lina", U15F),
      lic("sarah", "Sarah", U15F),
      lic("emma", "Emma", U15F), // a déjà répondu
      lic("coach-joueur", "Coralie", U15F, { public_coach: true, coached_team_ids: [U15F] }), // joueuse ET coach de l'équipe
      lic("mathis", "Mathis", U11M),
      lic("coach-lic", "Claire", null, { last_name: "DURAND", public_coach: true, coached_team_ids: [U15F] }),
    ],
  });
  state.trainingOccurrences = [
    occurrence(OCC, U15F, at(33)), // mardi 6 octobre 17:00 UTC = 19:00 Paris
    occurrence(FAR, U15F, at(4 * 24 + 9)),
    occurrence(CANCELLED, U15F, at(30), { status: "cancelled" }),
    occurrence(PAST, U15F, at(-24)),
    occurrence(OTHER_TEAM, U11M, at(33)),
  ];
  state.trainingResponses = [{ id: "r1", club_id: CLUB_A.id, occurrence_id: OCC, licencie_id: "emma", response: "PRESENT", responded_at: NOW.toISOString() }];
  state.publicTokens = ["lina", "coach-lic"].map((id) => ({ id: `tok-${id}`, club_id: CLUB_A.id, licencie_id: id, token_hash: hashPublicToken(`token-${id}`), email: null, created_at: "2026-10-01T00:00:00Z", revoked_at: null, revoked_by: null }));
});

afterEach(() => {
  vi.useRealTimers();
  setPushSenderFactoryForTests(() => null);
});

describe("relance manuelle d'un entraînement", () => {
  it("coach de l'équipe : relance des sans réponse, sans le coach-joueur ; texte générique ; message dans l'historique seulement", async () => {
    const res = await club(`/trainings/${OCC}/remind`, { body: { message: "  MESSAGE-SENTINELLE  " } });
    expect(res.status).toBe(200);
    const body = await json<Result>(res);
    expect(body.reminded).toBe(2);
    const row = state.responseReminders[0]!;
    expect(row).toMatchObject({ subject_type: "training", subject_id: OCC, team_id: U15F, automatic: false, sent_by_user_id: "coach-u15", message: "MESSAGE-SENTINELLE", created_at: NOW.toISOString() });
    // Lina et Sarah : Emma a répondu, Coralie coache l'équipe.
    expect([...(row.licencie_ids as string[])].sort()).toEqual(["lina", "sarah"]);

    const [notification] = outbox();
    expect(outbox()).toHaveLength(1);
    expect(notification).toMatchObject({ kind: "TRAINING_RESPONSE_REMINDER", dedupe_key: `reminder:${row.id}`, title: "Présent ou absent ?", body: "Entraînement demain à 19:00 : indique au coach si tu seras là." });
    expect([...notification!.licencie_ids].sort()).toEqual(["lina", "sarah"]);
    expect(JSON.stringify(outbox())).not.toContain("MESSAGE-SENTINELLE");

    expect(body.reminders).toMatchObject({ used: 1, max: 3, nextAllowedAt: at(12).toISOString() });
    expect(body.reminders.history[0]).toMatchObject({ automatic: false, count: 2, message: "MESSAGE-SENTINELLE", by: { kind: "user" } });
    // Jamais de coordonnées.
    for (const sentinel of ["fuite@example.test", "0600000000", "LIC-SENTINELLE"]) expect(JSON.stringify(body)).not.toContain(sentinel);
  });

  it("séance plus lointaine : libellé daté (« demain » serait faux)", async () => {
    expect((await club(`/trainings/${FAR}/remind`)).status).toBe(200);
    expect(outbox()[0]!.body).toBe("Entraînement le vendredi 9 octobre à 19:00 : indique au coach si tu seras là.");
  });

  it("droits : admin 200 ; coach d'une autre équipe 403 ; joueur 403 (aucune ligne ni notification)", async () => {
    currentUserId = "coach-u11";
    const other = await club(`/trainings/${OCC}/remind`);
    expect(other.status).toBe(403);
    currentUserId = "joueur";
    expect((await club(`/trainings/${OCC}/remind`)).status).toBe(403);
    expect(state.responseReminders).toHaveLength(0);
    expect(outbox()).toHaveLength(0);
    currentUserId = "admin";
    expect((await club(`/trainings/${OCC}/remind`)).status).toBe(200);
  });

  it("séance annulée ou passée → 409 TRAINING_CLOSED ; tout le monde a répondu → 409 NOTHING_TO_REMIND", async () => {
    for (const id of [CANCELLED, PAST]) {
      const res = await club(`/trainings/${id}/remind`);
      expect(res.status).toBe(409);
      expect((await json<{ error: { code: string } }>(res)).error.code).toBe("TRAINING_CLOSED");
    }
    state.trainingResponses.push(...["lina", "sarah"].map((id) => ({ id: `r-${id}`, club_id: CLUB_A.id, occurrence_id: OCC, licencie_id: id, response: "ABSENT", responded_at: NOW.toISOString() })));
    const none = await club(`/trainings/${OCC}/remind`);
    expect(none.status).toBe(409);
    expect((await json<{ error: { code: string } }>(none)).error.code).toBe("NOTHING_TO_REMIND");
    expect(state.responseReminders).toHaveLength(0);
  });

  it("12 h minimum (REMIND_TOO_SOON + nextAllowedAt), 3 au plus (REMIND_LIMIT_REACHED)", async () => {
    expect((await club(`/trainings/${OCC}/remind`)).status).toBe(200);
    vi.setSystemTime(at(3));
    const early = await club(`/trainings/${OCC}/remind`);
    expect(early.status).toBe(409);
    expect(await early.json()).toMatchObject({ error: { code: "REMIND_TOO_SOON", details: { nextAllowedAt: at(12).toISOString() } } });
    vi.setSystemTime(at(12));
    expect((await club(`/trainings/${OCC}/remind`)).status).toBe(200);
    vi.setSystemTime(at(24));
    expect((await club(`/trainings/${OCC}/remind`)).status).toBe(200);
    vi.setSystemTime(at(25));
    const fourth = await club(`/trainings/${OCC}/remind`);
    expect(fourth.status).toBe(409);
    expect((await json<{ error: { code: string } }>(fourth)).error.code).toBe("REMIND_LIMIT_REACHED");
    expect(state.responseReminders).toHaveLength(3);
    expect(outbox()).toHaveLength(3);
  });

  it("espace public : le coach de l'équipe relance (historique avec son prénom) ; un joueur 403", async () => {
    const res = await pub(`/trainings/${OCC}/remind`, "token-coach-lic", { message: "MESSAGE-SENTINELLE" });
    expect(res.status).toBe(200);
    expect(state.responseReminders[0]).toMatchObject({ sent_by_user_id: null, sent_by_licencie_id: "coach-lic" });
    expect((await json<Result>(res)).reminders.history[0]!.by).toEqual({ kind: "licencie", firstName: "Claire" });
    expect((await pub(`/trainings/${OCC}/remind`, "token-lina")).status).toBe(403);
  });

  it("message de plus de 300 caractères → 400", async () => {
    expect((await club(`/trainings/${OCC}/remind`, { body: { message: "x".repeat(301) } })).status).toBe(400);
    expect(state.responseReminders).toHaveLength(0);
  });
});
