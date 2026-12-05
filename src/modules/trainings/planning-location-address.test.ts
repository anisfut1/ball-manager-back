import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";

/** Adresse du lieu des séances dans le planning (espace club, espace public) et dans « À venir ». Données fictives. */
let state: FakeClubSupabaseState;
let reads: string[] = [];

vi.mock("../../auth/jwt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/jwt.js")>();
  return { ...actual, verifyAccessToken: vi.fn(async () => ({ id: "user-a", email: "user-a@example.test" })) };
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
const VENUE = "22222222-2222-4222-8222-00000000000a";
const SENTINEL = "SENTINELLE-ADRESSE-42 rue du Test, 34200 Sète";
const RANGE = "from=2026-10-05T00:00:00Z&to=2026-10-20T00:00:00Z";

type Event = Record<string, unknown> & { kind: "MATCH" | "TRAINING" };

const occurrence = (id: string, day: string, extra: Record<string, unknown> = {}) => ({ id, club_id: CLUB_A.id, team_id: U15F, series_id: null, series_date: null, starts_at: `${day}T17:00:00.000Z`, ends_at: `${day}T18:30:00.000Z`, club_venue_id: VENUE, location_label: null, status: "scheduled", cancel_reason: null, is_modified: false, ...extra });
const clubVenue = (address: string | null) => ({ id: VENUE, club_id: CLUB_A.id, name: "Gymnase du club", address, venue_id: "venue-1", active: true, sort_order: 0 });

const publicPost = (path: string) => app.request(`/v1/public/clubs/club-a/team-life${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tokens: ["token-lina"] }) });

const ENDPOINTS = [
  ["planning de l'espace club", async () => ((await (await app.request(`/v1/clubs/${CLUB_A.id}/team-life/planning?${RANGE}`, { headers: { authorization: "Bearer t" } })).json()) as { events: Event[] }).events],
  ["planning de l'espace public", async () => ((await (await publicPost(`/planning?${RANGE}`)).json()) as { events: Event[] }).events],
  ["« À venir » (action-center)", async () => ((await (await publicPost("/action-center")).json()) as { upcoming: Event[] }).upcoming],
] as const;

const KEYS = ["endsAt", "id", "isHome", "kind", "location", "locationAddress", "startsAt", "status", "team", "title"];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-05T08:00:00.000Z"));
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB_A }],
    teams: [{ id: U15F, club_id: CLUB_A.id, name: "U15", sexe: "F", active: true }],
    memberships: [{ id: "m-a", club_id: CLUB_A.id, user_id: "user-a", status: "active" }],
    roles: [{ membership_id: "m-a", role: "joueur" }],
    licencies: [{ id: "lina", club_id: CLUB_A.id, first_name: "Lina", last_name: "MARTIN", license_number: null, birth_date: null, email: null, phone: null, photo_url: null, active: true, team_id: U15F }],
    clubVenues: [clubVenue(SENTINEL)],
    trainingOccurrences: [occurrence("t1", "2026-10-06")],
    matches: [{ id: "m1", club_id: CLUB_A.id, numero: null, journee: null, match_datetime: "2026-10-10T16:00:00.000Z", is_home: true, opponent_name: "AGDE", venue_raw_label: "Libellé FFBB", score_home: null, score_away: null, status: "scheduled", emarque_status: "not_applicable", team_id: U15F, venue_id: "venue-1" }],
  });
  state.publicTokens = [{ id: "tok-lina", club_id: CLUB_A.id, licencie_id: "lina", token_hash: hashPublicToken("token-lina"), email: null, created_at: "2026-10-01T00:00:00Z", revoked_at: null, revoked_by: null }];
  reads = [];
});

afterEach(() => vi.useRealTimers());

describe.each(ENDPOINTS)("PlanningEventDto.locationAddress — %s", (_label, events) => {
  const byKind = async (kind: Event["kind"]) => (await events()).find((e) => e.kind === kind)!;

  it("séance : adresse du lieu ; match : null ; aucune autre clé nouvelle", async () => {
    const training = await byKind("TRAINING");
    expect(training.locationAddress).toBe(SENTINEL);
    expect(training.location).toBe("Gymnase du club");
    const game = await byKind("MATCH");
    expect(game.locationAddress).toBeNull();
    expect(game.location).toBe("Libellé FFBB");
    for (const e of [training, game]) expect(Object.keys(e).filter((k) => k !== "forFirstNames").sort()).toEqual(KEYS);
  });

  it.each([null, "", "   "])("gymnase sans adresse (%j) → null", async (address) => {
    state.clubVenues = [clubVenue(address)];
    expect((await byKind("TRAINING")).locationAddress).toBeNull();
  });

  it("lieu libre → null, jamais le libellé à la place de l'adresse", async () => {
    state.trainingOccurrences = [occurrence("t1", "2026-10-06", { location_label: "Plateau extérieur" })];
    const training = await byKind("TRAINING");
    expect(training.location).toBe("Plateau extérieur");
    expect(training.locationAddress).toBeNull();
  });

  it("pas de lecture de salle supplémentaire quand les séances se multiplient", async () => {
    const venueReads = () => reads.filter((t) => t === "venues" || t === "club_venues").sort();
    await events();
    const forOne = venueReads();
    expect(forOne).toContain("club_venues");
    state.trainingOccurrences = ["06", "07", "08", "09", "11", "12", "13", "14"].map((day) => occurrence(`t${day}`, `2026-10-${day}`));
    reads = [];
    expect((await events()).filter((e) => e.kind === "TRAINING")).toHaveLength(8);
    expect(venueReads()).toEqual(forOne);
  });
});
