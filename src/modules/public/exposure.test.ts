import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow, type FakeMatchRow } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";

/**
 * Exposition publique réduite (audit du 2026-12-09, P-1) : un visiteur non connecté
 * ne voit ni nom complet, ni photo, ni identifiant de mineur ; un membre du club
 * voit exactement ce qu'il voyait avant. Données fictives, sentinelles cherchées dans le JSON brut.
 */
let state: FakeClubSupabaseState;

vi.mock("../../auth/jwt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/jwt.js")>();
  return {
    ...actual,
    verifyAccessToken: vi.fn(async (token: string) => {
      const id = token.replace(/^jwt-/, "");
      if (!["faible", "fort"].includes(id)) throw new Error("jeton invalide");
      return { id, email: `${id}@example.test`, emailConfirmed: true };
    }),
  };
});

vi.mock("../../db/client.js", () => ({
  createServiceSupabaseClient: () => buildFakeClubSupabase(state),
  createUserSupabaseClient: () => buildFakeClubSupabase(state),
  createAnonSupabaseClient: () => ({}),
}));

const { app } = await import("../../app.js");

const CLUB_A = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "AAA0000001", ffbb_enabled: true, ffbb_next_sync_at: null };
const CLUB_B = { ...CLUB_A, id: "bbbbbbbb-0000-0000-0000-000000000000", slug: "club-b", ffbb_club_id: "BBB0000002" };

const ADULT_ID = "22222222-2222-4222-8222-000000000001";
const MINOR_ID = "22222222-2222-4222-8222-000000000002";
const UNKNOWN_ID = "22222222-2222-4222-8222-000000000003";
const OUTSIDER_ID = "22222222-2222-4222-8222-000000000009";
const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const MATCH_ID = "44444444-4444-4444-8444-444444444444";
const storedPhoto = (clubId: string, id: string) => `https://x.supabase.co/storage/v1/object/public/licencie-photos/${clubId}/${id}/p.webp`;
const signedPhoto = (id: string) => expect.stringContaining(`/object/sign/licencie-photos/${CLUB_A.id}/${id}/p.webp?token=`);
const MEMBER_TOKEN = "member-token-0123456789";
const OTHER_CLUB_TOKEN = "other-club-token-0123456789";

function lic(id: string, first: string, last: string, birth: string | null, extra: Partial<FakeLicencieRow> = {}): FakeLicencieRow {
  return { id, club_id: CLUB_A.id, first_name: first, last_name: last, license_number: "VT000", birth_date: birth, email: "x@example.test", phone: "0600000000", photo_url: storedPhoto((extra.club_id as string | undefined) ?? CLUB_A.id, id), team_id: TEAM_ID, active: true, category_label: "U15", sexe: "F", ...extra };
}

const MATCH: FakeMatchRow = { id: MATCH_ID, club_id: CLUB_A.id, numero: "15", journee: null, match_datetime: "2026-10-03T13:00:00Z", is_home: true, opponent_name: "AGDE", venue_raw_label: null, score_home: 50, score_away: 40, status: "played", emarque_status: "imported", team_id: TEAM_ID };

const base = "/v1/public/clubs/club-a";
const get = (path: string, headers: Record<string, string> = {}) => app.request(`${base}${path}`, { headers });
const member = { "x-personal-link-token": MEMBER_TOKEN };
const otherClub = { "x-personal-link-token": OTHER_CLUB_TOKEN };

/** Noms complets, photos et dates de naissance : jamais dans une réponse anonyme. */
const SENTINELS = ["Dupontelle", "Martineau", "Inconnue", "Adverse", "Entraineur", "Arbitre", "Tablier", "photos/", "1990-04-02", "2012-04-02", "birth_date", "birthDate"];

beforeEach(() => {
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB_A }, { ...CLUB_B }],
    teams: [{ id: TEAM_ID, club_id: CLUB_A.id, name: "U15", sexe: "F", active: true }],
    licencies: [
      lic(ADULT_ID, "Camille", "Dupontelle", "1990-04-02"),
      lic(MINOR_ID, "Léa", "Martineau", "2012-04-02"),
      lic(UNKNOWN_ID, "Noa", "Inconnue", null),
      lic(OUTSIDER_ID, "Zoé", "Autre", "1990-01-01", { club_id: CLUB_B.id }),
      // Membre qui consulte (lien personnel) : majeur du club A.
      lic("22222222-2222-4222-8222-0000000000a1", "Membre", "Ordinaire", "1980-01-01", { photo_url: null }),
    ],
    matches: [MATCH],
  });
  state.publicTokens.push({ id: "tok-m", club_id: CLUB_A.id, licencie_id: "22222222-2222-4222-8222-0000000000a1", token_hash: hashPublicToken(MEMBER_TOKEN), email: null, revoked_at: null } as never);
  state.publicTokens.push({ id: "tok-b", club_id: CLUB_B.id, licencie_id: OUTSIDER_ID, token_hash: hashPublicToken(OTHER_CLUB_TOKEN), email: null, revoked_at: null } as never);
});

function expectNoSentinel(raw: string) {
  for (const s of SENTINELS) expect(raw, `« ${s} » ne doit pas apparaître`).not.toContain(s);
}

describe("GET /players/:id", () => {
  it("anonyme, majeur : 200, prénom + initiale, sans photo, stats conservées", async () => {
    const res = await get(`/players/${ADULT_ID}`);
    expect(res.status).toBe(200);
    const raw = await res.text();
    const body = JSON.parse(raw);
    expect(body.player).toEqual({ id: ADULT_ID, firstName: "Camille", lastName: "D.", photoUrl: null, categoryLabel: "U15", sexe: "F" });
    expect(body.season).toBeDefined();
    expect(body.recentMatches).toBeDefined();
    expectNoSentinel(raw);
  });

  it("anonyme, mineur ou âge inconnu : 404, identique à un identifiant inconnu (statut et corps)", async () => {
    const unknown = await get("/players/99999999-9999-4999-8999-999999999999");
    const unknownBody = await unknown.text();
    expect(unknown.status).toBe(404);
    for (const id of [MINOR_ID, UNKNOWN_ID]) {
      const res = await get(`/players/${id}`);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe(unknownBody);
    }
  });

  it("authentifié (lien personnel du club) : réponse complète, mineur compris", async () => {
    const res = await get(`/players/${MINOR_ID}`, member);
    expect(res.status).toBe(200);
    expect((await res.json()).player).toEqual({ id: MINOR_ID, firstName: "Léa", lastName: "Martineau", photoUrl: signedPhoto(MINOR_ID), categoryLabel: "U15", sexe: "F" });
    expect((await (await get(`/players/${ADULT_ID}`, member)).json()).player.lastName).toBe("Dupontelle");
  });

  it("lien personnel d'un AUTRE club : traité comme anonyme", async () => {
    expect((await get(`/players/${MINOR_ID}`, otherClub)).status).toBe(404);
    expect((await (await get(`/players/${ADULT_ID}`, otherClub)).json()).player.lastName).toBe("D.");
  });

  it("rattachement sans preuve (request) : traité comme anonyme", async () => {
    state.accountLinks.push({ id: "l1", club_id: CLUB_A.id, user_id: "faible", licencie_id: ADULT_ID, status: "active", source: "request" });
    const headers = { authorization: "Bearer jwt-faible" };
    expect((await get(`/players/${MINOR_ID}`, headers)).status).toBe(404);
    expect((await (await get(`/players/${ADULT_ID}`, headers)).json()).player.photoUrl).toBeNull();
  });

  it("rattachement à preuve forte : réponse complète", async () => {
    state.accountLinks.push({ id: "l2", club_id: CLUB_A.id, user_id: "fort", licencie_id: ADULT_ID, status: "active", source: "personal_link" });
    const res = await get(`/players/${MINOR_ID}`, { authorization: "Bearer jwt-fort" });
    expect(res.status).toBe(200);
    expect((await res.json()).player.lastName).toBe("Martineau");
  });

  it("jeton invalide : anonyme, sans 401", async () => {
    expect((await get(`/players/${MINOR_ID}`, { authorization: "Bearer jwt-n-importe-quoi" })).status).toBe(404);
  });
});

describe("GET /matches/:matchId", () => {
  beforeEach(() => {
    const p = (id: string, side: string, first: string, last: string, licencieId: string | null) => ({ id, club_id: CLUB_A.id, match_id: MATCH_ID, team_side: side, jersey_number: "7", first_name: first, last_name: last, is_captain: false, is_starter: true, licencie_id: licencieId });
    state.matchParticipants = [p("p1", "home", "Camille", "Dupontelle", ADULT_ID), p("p2", "home", "Léa", "Martineau", MINOR_ID), p("p3", "away", "Sam", "Adverse", null), p("p4", "home", "Noa", "Inconnue", UNKNOWN_ID)];
    state.playerMatchStats = state.matchParticipants.map((row) => ({
      participant_id: row.id,
      club_id: CLUB_A.id,
      match_id: MATCH_ID,
      seconds_played: 600,
      points: 5,
      three_points_made: 1,
      two_points_interior_made: 1,
      two_points_exterior_made: 1,
      free_throws_made: 0,
      fouls_committed: 1,
      match_participants: { team_side: row.team_side, jersey_number: row.jersey_number, first_name: row.first_name, last_name: row.last_name, licencie_id: row.licencie_id },
    }));
    state.matchCoaches = [{ club_id: CLUB_A.id, match_id: MATCH_ID, team_side: "home", role: "head", first_name: "Paul", last_name: "Entraineur", licencie_id: ADULT_ID }];
    state.matchOfficials = [{ club_id: CLUB_A.id, match_id: MATCH_ID, role: "referee", first_name: "Alex", last_name: "Arbitre", licencie_id: null }];
    state.matchTableOfficials = [{ club_id: CLUB_A.id, match_id: MATCH_ID, role: "scorer", first_name: "Tina", last_name: "Tablier", licencie_id: MINOR_ID }];
  });

  it("anonyme : tout le monde en prénom + initiale, photos nulles, identifiant seulement pour un majeur lié", async () => {
    const res = await get(`/matches/${MATCH_ID}`);
    expect(res.status).toBe(200);
    const raw = await res.text();
    const body = JSON.parse(raw);
    expect(body.participants.map((p: { lastName: string; licencieId: string | null }) => [p.lastName, p.licencieId])).toEqual([
      ["D.", ADULT_ID],
      ["M.", null],
      ["A.", null],
      ["I.", null],
    ]);
    expect(body.participants.map((p: { firstName: string }) => p.firstName)).toEqual(["Camille", "Léa", "Sam", "Noa"]);
    expect(body.stats.map((s: { lastName: string; licencieId: string | null; photoUrl: string | null }) => [s.lastName, s.licencieId, s.photoUrl])).toEqual([
      ["D.", ADULT_ID, null],
      ["M.", null, null],
      ["A.", null, null],
      ["I.", null, null],
    ]);
    expect(body.coaches).toMatchObject([{ firstName: "Paul", lastName: "E.", licencieId: ADULT_ID }]);
    expect(body.officials).toMatchObject([{ firstName: "Alex", lastName: "A.", licencieId: null }]);
    expect(body.tableOfficials).toMatchObject([{ firstName: "Tina", lastName: "T.", licencieId: null }]);
    expect(body.stats[0].points).toBe(5);
    expectNoSentinel(raw);
  });

  it("authentifié : identique à avant (noms complets, photos, identifiants)", async () => {
    const body = await (await get(`/matches/${MATCH_ID}`, member)).json();
    expect(body.participants.map((p: { lastName: string; licencieId: string | null }) => [p.lastName, p.licencieId])).toEqual([
      ["Dupontelle", ADULT_ID],
      ["Martineau", MINOR_ID],
      ["Adverse", null],
      ["Inconnue", UNKNOWN_ID],
    ]);
    expect(body.stats.map((s: { photoUrl: string | null }) => s.photoUrl)).toEqual([signedPhoto(ADULT_ID), signedPhoto(MINOR_ID), null, signedPhoto(UNKNOWN_ID)]);
    expect(body.coaches[0]).toMatchObject({ lastName: "Entraineur", licencieId: ADULT_ID });
    expect(body.tableOfficials[0]).toMatchObject({ lastName: "Tablier", licencieId: MINOR_ID });
  });

  it("lien personnel d'un autre club : anonyme", async () => {
    const raw = await (await get(`/matches/${MATCH_ID}`, otherClub)).text();
    expectNoSentinel(raw);
  });
});

describe("GET /table-leaderboard", () => {
  beforeEach(() => {
    const past = new Date(Date.now() - 86_400_000).toISOString();
    state.matches = [{ ...MATCH, match_datetime: past }];
    state.tableAssignments = [
      { id: "t1", club_id: CLUB_A.id, match_id: MATCH_ID, licencie_id: ADULT_ID, role: "SCORER", created_by: null },
      { id: "t2", club_id: CLUB_A.id, match_id: MATCH_ID, licencie_id: MINOR_ID, role: "TIMEKEEPER", created_by: null },
      { id: "t3", club_id: CLUB_A.id, match_id: MATCH_ID, licencie_id: UNKNOWN_ID, role: "REFEREE", created_by: null },
    ] as never;
  });

  it("anonyme : prénom + initiale, sans photo ; majeur garde son id, mineur et âge inconnu un UUID aléatoire (transitoire)", async () => {
    const first = await get("/table-leaderboard");
    const raw = await first.text();
    const body = JSON.parse(raw);
    const byFirst = Object.fromEntries(body.entries.map((e: { licencie: { firstName: string } }) => [e.licencie.firstName, e.licencie]));
    expect(byFirst["Camille"]).toEqual({ id: ADULT_ID, firstName: "Camille", lastName: "D.", photoUrl: null });
    expect(byFirst["Léa"]).toMatchObject({ lastName: "M.", photoUrl: null });
    expect(byFirst["Léa"].id).toMatch(/^[0-9a-f-]{36}$/);
    expect(byFirst["Léa"].id).not.toBe(MINOR_ID);
    expect(byFirst["Noa"].id).not.toBe(UNKNOWN_ID);
    expectNoSentinel(raw);
    expect(raw).not.toContain(MINOR_ID);
    expect(raw).not.toContain(UNKNOWN_ID);

    // Différent à chaque requête : aucun suivi possible, et la fiche répond 404.
    const second = await (await get("/table-leaderboard")).json();
    const secondMinor = second.entries.find((e: { licencie: { firstName: string } }) => e.licencie.firstName === "Léa").licencie.id;
    expect(secondMinor).not.toBe(byFirst["Léa"].id);
    expect((await get(`/players/${byFirst["Léa"].id}`)).status).toBe(404);
  });

  it("le classement et les rangs ne changent pas avec la réduction", async () => {
    const anon = await (await get("/table-leaderboard")).json();
    const auth = await (await get("/table-leaderboard", member)).json();
    expect(anon.entries.map((e: { rank: number; done: number }) => [e.rank, e.done])).toEqual(auth.entries.map((e: { rank: number; done: number }) => [e.rank, e.done]));
    expect(anon.totalDone).toBe(auth.totalDone);
  });

  it("authentifié : identique à avant (nom complet, photo, identifiants)", async () => {
    const body = await (await get("/table-leaderboard", member)).json();
    const byFirst = Object.fromEntries(body.entries.map((e: { licencie: { firstName: string } }) => [e.licencie.firstName, e.licencie]));
    expect(byFirst["Léa"]).toEqual({ id: MINOR_ID, firstName: "Léa", lastName: "Martineau", photoUrl: signedPhoto(MINOR_ID) });
    expect(byFirst["Camille"]).toEqual({ id: ADULT_ID, firstName: "Camille", lastName: "Dupontelle", photoUrl: signedPhoto(ADULT_ID) });
  });

  it("lien personnel d'un autre club : anonyme", async () => {
    expectNoSentinel(await (await get("/table-leaderboard", otherClub)).text());
  });
});

describe("routes personnelles : refusent un appel sans jeton (comportement inchangé)", () => {
  const paths = ["/home", "/coach-tasks", "/coach-tasks/admin", "/team-life/teams/11111111-1111-4111-8111-111111111111/trainings", "/team-life/trainings/55555555-5555-4555-8555-555555555555", "/me", "/derogation-requests/context"];
  for (const path of paths) {
    it(`GET ${path} sans jeton : 4xx, aucune donnée de personne`, async () => {
      const res = await get(path);
      expect([400, 401, 403]).toContain(res.status);
      expectNoSentinel(await res.text());
    });
  }
});

describe("POST /licencies/search (P-2) : l'identifiant ne mène plus à une fiche complète", () => {
  const search = (q: string) => app.request(`${base}/licencies/search`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ q }) });

  it("un mineur est trouvable (rattachement), mais son identifiant n'ouvre aucune fiche publique", async () => {
    const res = await search("Léa Martineau");
    expect(res.status).toBe(200);
    const raw = await res.text();
    const body = JSON.parse(raw);
    expect(body.licencies).toEqual([{ id: MINOR_ID, firstName: "Léa", lastInitial: "M" }]);
    expect(raw).not.toContain("Martineau");
    expect(raw).not.toContain("photos/");
    expect(res.headers.get("cache-control")).toBe("no-store");
    // L'identifiant renvoyé ne donne que la même 404 qu'un identifiant inconnu.
    expect((await get(`/players/${body.licencies[0].id}`)).status).toBe(404);
  });

  it("un majeur : l'identifiant ouvre seulement la fiche réduite", async () => {
    const body = await (await search("Camille Dupontelle")).json();
    const profile = await (await get(`/players/${body.licencies[0].id}`)).json();
    expect(profile.player).toMatchObject({ lastName: "D.", photoUrl: null });
  });
});

describe("en-têtes de cache des routes qui dépendent de l'authentification", () => {
  const VARY = ["authorization", "x-personal-link-token", "x-bm-as"];
  const routes = () => [`/players/${ADULT_ID}`, `/matches/${MATCH_ID}`, "/table-leaderboard"];

  for (const path of ["player", "match", "leaderboard"]) {
    const idx = ["player", "match", "leaderboard"].indexOf(path);
    it(`${path} : authentifié → private, no-store ; anonyme → revalidation obligatoire ; Vary sur les jetons`, async () => {
      const route = routes()[idx]!;
      const auth = await get(route, member);
      expect(auth.status).toBe(200);
      expect(auth.headers.get("cache-control")).toBe("private, no-store");
      const anon = await get(route);
      expect(anon.status).toBe(200);
      expect(anon.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
      for (const res of [auth, anon]) {
        const vary = (res.headers.get("vary") ?? "").toLowerCase();
        for (const h of VARY) expect(vary, `Vary doit contenir ${h}`).toContain(h);
      }
    });
  }

  it("la 404 d'une fiche de mineur porte aussi Vary, jamais un cache partagé", async () => {
    const res = await get(`/players/${MINOR_ID}`);
    expect(res.status).toBe(404);
    expect((res.headers.get("vary") ?? "").toLowerCase()).toContain("authorization");
    expect(res.headers.get("cache-control") ?? "").not.toMatch(/s-maxage|max-age=[1-9]/);
  });
});
