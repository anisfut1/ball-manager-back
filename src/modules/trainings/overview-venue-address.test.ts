import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow, type FakeMatchRow } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";

/** Adresse de la salle du prochain match sur la page Équipe : compte connecté et lien personnel. Données fictives. */
let state: FakeClubSupabaseState;
let currentUserId = "coach-u15";
let reads: string[] = [];

vi.mock("../../auth/jwt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/jwt.js")>();
  return { ...actual, verifyAccessToken: vi.fn(async () => ({ id: currentUserId, email: `${currentUserId}@example.test` })) };
});
/** Base factice qui note chaque table lue. */
const tracked = () => {
  const db = buildFakeClubSupabase(state);
  return { ...db, from: (table: string) => (reads.push(table), db.from(table)) };
};
vi.mock("../../db/client.js", () => ({
  createUserSupabaseClient: () => tracked(),
  createServiceSupabaseClient: () => tracked(),
  createAnonSupabaseClient: () => ({}),
}));

const { app } = await import("../../app.js");

const CLUB_A = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const U15F = "11111111-1111-4111-8111-000000000015";
const SENTINEL = "SENTINELLE-ADRESSE-42 rue du Test, 34200 Sète";
const VENUE = "venue-1";

function lic(id: string, teamId: string | null, extra: Partial<FakeLicencieRow> = {}): FakeLicencieRow {
  return { id, club_id: CLUB_A.id, first_name: id, last_name: "MARTIN", license_number: null, birth_date: null, email: null, phone: null, photo_url: null, active: true, team_id: teamId, ...extra };
}

const match = (id: string, day: string): FakeMatchRow => ({ id, club_id: CLUB_A.id, numero: null, journee: null, match_datetime: `${day}T16:00:00.000Z`, is_home: true, opponent_name: "AGDE", venue_raw_label: "Libellé FFBB", score_home: null, score_away: null, status: "scheduled", emarque_status: "not_applicable", team_id: U15F, venue_id: VENUE });

const path = (who: string) => `/teams/${U15F}/overview${who}`;
const account = (userId: string) => () => ((currentUserId = userId), app.request(`/v1/clubs/${CLUB_A.id}/team-life${path("")}`, { headers: { authorization: "Bearer t" } }));
const link = (licencieId: string) => () => app.request(`/v1/public/clubs/club-a/team-life${path("")}`, { headers: { "x-personal-link-token": `token-${licencieId}` } });

const VIEWERS = [
  ["compte du coach", account("coach-u15"), true],
  ["compte d'un membre sans gestion", account("membre"), false],
  ["lien personnel du coach", link("coach-lic"), true],
  ["lien personnel d'une joueuse", link("lina"), false],
] as const;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-05T08:00:00.000Z"));
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB_A }],
    teams: [{ id: U15F, club_id: CLUB_A.id, name: "U15", sexe: "F", active: true }],
    memberships: [
      { id: "m-coach", club_id: CLUB_A.id, user_id: "coach-u15", status: "active" },
      { id: "m-membre", club_id: CLUB_A.id, user_id: "membre", status: "active" },
    ],
    roles: [
      { membership_id: "m-coach", role: "coach", scope_team_id: U15F },
      { membership_id: "m-membre", role: "joueur" },
    ],
    licencies: [lic("lina", U15F), lic("coach-lic", null, { public_coach: true, coached_team_ids: [U15F] })],
    matches: [match("m1", "2026-10-10")],
    venues: [{ id: VENUE, name: "SALLE FFBB", address: null }],
    clubVenues: [{ id: "cv-1", club_id: CLUB_A.id, venue_id: VENUE, name: "Gymnase du club", address: SENTINEL, active: true, sort_order: 0 }],
  });
  state.publicTokens = ["lina", "coach-lic"].map((id) => ({ id: `tok-${id}`, club_id: CLUB_A.id, licencie_id: id, token_hash: hashPublicToken(`token-${id}`), email: null, created_at: "2026-10-01T00:00:00Z", revoked_at: null, revoked_by: null }));
  reads = [];
});

afterEach(() => vi.useRealTimers());

describe.each(VIEWERS)("TeamOverviewDto.nextMatch.venueAddress — %s", (_label, get, manages) => {
  const nextMatch = async () => {
    const res = await get();
    expect(res.status).toBe(200);
    return ((await res.json()) as { nextMatch: Record<string, unknown> | null }).nextMatch;
  };
  const expected = (venueAddress: string | null) => ({
    id: "m1",
    startsAt: "2026-10-10T16:00:00.000Z",
    isHome: true,
    opponent: "AGDE",
    venueName: manages ? "Gymnase du club" : "Libellé FFBB",
    venueAddress,
    convocation: manages ? { sent: false, convoked: 0, confirmed: 0, declined: 0, pending: 0 } : null,
    availability: manages ? { open: false, noResponse: 1 } : null,
  });

  it("adresse du gymnase, sans autre clé nouvelle ni champ modifié", async () => {
    expect(await nextMatch()).toEqual(expected(SENTINEL));
  });

  it.each([null, "", "   "])("gymnase sans adresse (%j) → null", async (address) => {
    state.clubVenues = [{ ...state.clubVenues[0]!, address }];
    state.venues = [{ id: VENUE, name: "SALLE FFBB", address }];
    expect(await nextMatch()).toEqual(expected(null));
  });

  it("match sans salle reliée → null, le libellé FFBB reste le nom", async () => {
    state.matches = [{ ...match("m1", "2026-10-10"), venue_id: null }];
    expect(await nextMatch()).toEqual({ ...expected(null), venueName: "Libellé FFBB" });
  });

  it("sans prochain match → `nextMatch: null`", async () => {
    state.matches = [];
    expect(await nextMatch()).toBeNull();
  });

  it("la salle n'est lue que pour le prochain match, quel que soit le nombre de matchs à venir", async () => {
    await nextMatch();
    const forOne = reads.filter((t) => t === "venues" || t === "club_venues").sort();
    expect(forOne).toContain("venues");
    state.matches = ["2026-10-10", "2026-10-17", "2026-10-24", "2026-10-31"].map((day, i) => match(`m${i + 1}`, day));
    reads = [];
    await nextMatch();
    expect(reads.filter((t) => t === "venues" || t === "club_venues").sort()).toEqual(forOne);
  });
});
