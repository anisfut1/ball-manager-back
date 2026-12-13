import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";
import { setPushSenderFactoryForTests } from "../push/service.js";
import { recordReminder } from "../reminders/service.js";

/** Statut des relances dans le détail d'une séance. Données fictives. */
let state: FakeClubSupabaseState;
let currentUserId = "coach-u15";

vi.mock("../../auth/jwt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/jwt.js")>();
  return { ...actual, verifyAccessToken: vi.fn(async () => ({ id: currentUserId, email: `${currentUserId}@example.test` })) };
});
/** Nombre d'appels `from()` : le détail doit en faire le même nombre quel que soit l'historique des relances. */
let fromCalls = 0;
const counting = () => {
  const db = buildFakeClubSupabase(state);
  const from = db.from.bind(db);
  (db as { from: unknown }).from = (table: string) => {
    fromCalls += 1;
    return from(table as never);
  };
  return db;
};

vi.mock("../../db/client.js", () => ({
  createUserSupabaseClient: () => counting(),
  createServiceSupabaseClient: () => counting(),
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
const json = async <T>(res: Response) => (await res.json()) as T;
const occurrence = (id: string, teamId: string, startsAt: Date, extra: Record<string, unknown> = {}) => ({ id, club_id: CLUB_A.id, team_id: teamId, starts_at: startsAt.toISOString(), ends_at: new Date(startsAt.getTime() + 1.5 * H).toISOString(), status: "scheduled", ...extra });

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

const detailClub = () => app.request(`/v1/clubs/${CLUB_A.id}/team-life/trainings/${OCC}`, { headers: { authorization: "Bearer t" } });
const detailPub = (token: string) => app.request(`/v1/public/clubs/club-a/team-life/trainings/${OCC}`, { headers: { "x-personal-link-token": token } });
type Detail = { training: { id: string }; roster: unknown[]; reminders?: { used: number; max: number; nextAllowedAt: string | null; history: { automatic: boolean; count: number; message: string | null; by: { kind: string; firstName: string | null } | null }[] } };

describe("détail d'une séance : reminders", () => {
  it("coach et admin : used, max, nextAllowedAt et history exacts après une relance manuelle puis une automatique", async () => {
    expect((await club(`/trainings/${OCC}/remind`, { body: { message: "Venez !" } })).status).toBe(200);
    vi.setSystemTime(at(13));
    await recordReminder(buildFakeClubSupabase(state), { clubId: CLUB_A.id, subjectType: "training", subjectId: OCC, teamId: U15F, automatic: true, licencieIds: ["lina"], now: at(13) });
    const expected = {
      used: 2,
      max: 3,
      nextAllowedAt: at(25).toISOString(),
      history: [
        { id: expect.any(String), at: at(13).toISOString(), automatic: true, by: null, count: 1, message: null },
        { id: expect.any(String), at: NOW.toISOString(), automatic: false, by: { kind: "user", firstName: null }, count: 2, message: "Venez !" },
      ],
    };
    for (const user of ["coach-u15", "admin"]) {
      currentUserId = user;
      const res = await detailClub();
      expect(res.status).toBe(200);
      const body = await json<Detail>(res);
      expect(body.reminders).toEqual(expected);
      expect(body.roster.length).toBeGreaterThan(0);
    }
    const pubRes = await detailPub("token-coach-lic");
    expect(pubRes.status).toBe(200);
    expect((await json<Detail>(pubRes)).reminders).toEqual(expected);
  });

  it("aucune relance : used 0, nextAllowedAt null, historique vide", async () => {
    expect((await json<Detail>(await detailClub())).reminders).toEqual({ used: 0, max: 3, nextAllowedAt: null, history: [] });
  });

  it("joueur ou coach d'une autre équipe : 403, aucun champ reminders", async () => {
    currentUserId = "joueur";
    const club403 = await detailClub();
    expect(club403.status).toBe(403);
    expect(JSON.stringify(await club403.json())).not.toContain("reminders");
    currentUserId = "coach-u11";
    expect((await detailClub()).status).toBe(403);
    const pub403 = await detailPub("token-lina");
    expect(pub403.status).toBe(403);
    expect(JSON.stringify(await pub403.json())).not.toContain("reminders");
  });

  it("nombre de requêtes fixe : identique avec 1 ou 3 relances (la résolution des auteurs est groupée)", async () => {
    const measure = async () => {
      fromCalls = 0;
      expect((await detailClub()).status).toBe(200);
      return fromCalls;
    };
    const remind = (i: number) => recordReminder(buildFakeClubSupabase(state), { clubId: CLUB_A.id, subjectType: "training", subjectId: OCC, teamId: U15F, licencieIds: ["lina"], sentByUserId: i % 2 ? "admin" : "coach-u15", now: at(i * 13 - 40) });
    await remind(0);
    const one = await measure();
    await remind(1);
    await remind(2);
    expect(await measure()).toBe(one);
  });
});
