import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeMatchRow } from "../../test-support/fake-club-supabase.js";

/** Adresse de la salle dans le détail d'un match : route du club et route publique. Données fictives. */
let state: FakeClubSupabaseState;

vi.mock("../../auth/jwt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/jwt.js")>();
  return { ...actual, verifyAccessToken: vi.fn(async () => ({ id: "user-a", email: "user-a@example.test" })) };
});
vi.mock("../../db/client.js", () => ({
  createUserSupabaseClient: () => buildFakeClubSupabase(state),
  createServiceSupabaseClient: () => buildFakeClubSupabase(state),
  createAnonSupabaseClient: () => ({}),
}));

const { app } = await import("../../app.js");

const CLUB_A = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const CLUB_B_ID = "bbbbbbbb-0000-0000-0000-000000000000";
const SENTINEL = "SENTINELLE-ADRESSE-42 rue du Test, 34200 Sète";
const VENUE = "venue-1";

const MATCH: FakeMatchRow = {
  id: "match-a",
  club_id: CLUB_A.id,
  numero: "15",
  journee: "3",
  match_datetime: "2026-10-03T13:00:00Z",
  is_home: true,
  opponent_name: "ADVERSAIRE",
  venue_raw_label: "GYMNASE TEST — libellé FFBB",
  score_home: null,
  score_away: null,
  status: "scheduled",
  emarque_status: "not_applicable",
  team_id: null,
  venue_id: VENUE,
};

/** Réponse complète : les champs d'avant gardent leurs valeurs, et la seule clé nouvelle est `venueAddress`. */
const expected = (venueAddress: string | null) => ({
  id: "match-a",
  numero: "15",
  journee: "3",
  matchDatetime: "2026-10-03T13:00:00Z",
  isHome: true,
  teamName: null,
  competitionName: null,
  categoryLabel: null,
  opponentName: "ADVERSAIRE",
  venueLabel: "GYMNASE TEST — libellé FFBB",
  venueAddress,
  scoreHome: null,
  scoreAway: null,
  status: "scheduled",
  emarque: { status: "not_applicable", source: null, lastRetrievedAt: null, qualityWarningCount: null, parserVersion: null, discoveredAt: null, importedAt: null, qualityWarnings: [], lastError: null },
  participants: [],
  coaches: [],
  officials: [],
  tableOfficials: [],
  stats: [],
});

const ROUTES = [
  ["route du club (session)", () => app.request(`/v1/clubs/${CLUB_A.id}/matches/match-a`, { headers: { authorization: "Bearer t" } })],
  ["route publique (sans session)", () => app.request("/v1/public/clubs/club-a/matches/match-a")],
] as const;

const clubVenue = (address: string | null, clubId = CLUB_A.id) => ({ id: `cv-${clubId}`, club_id: clubId, venue_id: VENUE, name: "Gymnase du club", address, active: true, sort_order: 0 });

beforeEach(() => {
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB_A }],
    memberships: [{ id: "m-a", club_id: CLUB_A.id, user_id: "user-a", status: "active" }],
    roles: [{ membership_id: "m-a", role: "joueur" }],
    matches: [{ ...MATCH }],
    venues: [{ id: VENUE, name: "GYMNASE TEST", address: null }],
    clubVenues: [clubVenue(SENTINEL)],
  });
});

describe.each(ROUTES)("MatchDetailsDto.venueAddress — %s", (_label, get) => {
  const body = async () => {
    const res = await get();
    expect(res.status).toBe(200);
    // `opponentLogoUrl` n'existe pas dans la ligne factice : absent du JSON.
    return res.json();
  };

  it("adresse du gymnase du club, sans autre clé nouvelle ni champ modifié", async () => {
    expect(await body()).toEqual(expected(SENTINEL));
    expect(Object.keys(await body()).sort()).toEqual(Object.keys(expected(null)).sort());
  });

  it.each([null, "", "   "])("gymnase sans adresse (%j) → null", async (address) => {
    state.clubVenues = [clubVenue(address)];
    state.venues = [{ id: VENUE, name: "GYMNASE TEST", address }];
    expect(await body()).toEqual(expected(null));
  });

  it("match sans salle reliée (libellé FFBB seul) → null, `venueLabel` inchangé", async () => {
    state.matches = [{ ...MATCH, venue_id: null }];
    expect(await body()).toEqual(expected(null));
  });

  it("match à l'extérieur relié à une salle FFBB → adresse de cette salle, jamais celle saisie par un autre club", async () => {
    state.matches = [{ ...MATCH, is_home: false }];
    state.venues = [{ id: VENUE, name: "SALLE ADVERSE", address: SENTINEL }];
    state.clubVenues = [clubVenue("adresse d'un autre club", CLUB_B_ID)];
    expect(await body()).toEqual({ ...expected(SENTINEL), isHome: false });
  });
});
