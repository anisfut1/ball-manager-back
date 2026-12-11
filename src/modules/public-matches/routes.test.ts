import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildFakeClubSupabase,
  makeFakeClubSupabaseState,
  type FakeClubSupabaseState,
  type FakeMatchDocumentRow,
  type FakeMatchRow,
  type FakeTeamRow,
} from "../../test-support/fake-club-supabase.js";

let state: FakeClubSupabaseState;

vi.mock("../../db/client.js", () => ({
  createServiceSupabaseClient: () => buildFakeClubSupabase(state),
  createUserSupabaseClient: () => buildFakeClubSupabase(state),
  createAnonSupabaseClient: () => ({}),
}));

const { app } = await import("../../app.js");

/**
 * Vue PUBLIQUE en lecture seule des matchs (retour du club, 2026-09-29 :
 * "toutes les infos en vue directe... sans compte, en libre service").
 * Contrairement à `public-tables`, AUCUN jeton ici — la seule preuve
 * d'identité nécessaire est le slug du club lui-même (public par nature).
 * Ce fichier vérifie surtout l'isolation cross-tenant (le code applicatif,
 * pas la RLS, doit garantir qu'un club ne voit jamais les données d'un
 * autre) et qu'aucune fonction admin (URL de téléchargement, écriture) ne
 * fuit vers ce routeur.
 */

const CLUB_A = {
  id: "aaaaaaaa-0000-0000-0000-000000000000",
  slug: "club-a",
  name: "Club A Basket",
  short_name: null,
  logo_url: null,
  accent_color: null,
  timezone: "Europe/Paris",
  status: "active" as const,
  ffbb_club_id: "AAA0000001",
  ffbb_enabled: true,
  ffbb_next_sync_at: null,
};
const CLUB_B = { ...CLUB_A, id: "bbbbbbbb-0000-0000-0000-000000000000", slug: "club-b", ffbb_club_id: "BBB0000002" };

const TEAM_U13M: FakeTeamRow = { id: "team-u13m", club_id: CLUB_A.id, name: "U13 M", sexe: "M", active: true };

const MATCH_A: FakeMatchRow = {
  id: "match-a",
  club_id: CLUB_A.id,
  numero: "15",
  journee: null,
  match_datetime: "2026-10-03T13:00:00Z",
  is_home: true,
  opponent_name: "MEZE LOUPIAN",
  venue_raw_label: "GYMNASE MAURICE CLAVEL",
  score_home: null,
  score_away: null,
  status: "scheduled",
  emarque_status: "not_applicable",
  team_id: TEAM_U13M.id,
};

const MATCH_B: FakeMatchRow = { ...MATCH_A, id: "match-b", club_id: CLUB_B.id };

const DOCUMENT_A: FakeMatchDocumentRow = {
  id: "document-a",
  club_id: CLUB_A.id,
  match_id: MATCH_A.id,
  type: "match_sheet",
  filename: "feuille.pdf",
  mime_type: "application/pdf",
  status: "downloaded",
  discovered_at: "2026-10-03T15:00:00Z",
  downloaded_at: "2026-10-03T15:05:00Z",
  storage_path: "club-a/match-a/feuille.pdf",
  source: "fbi",
  purged_at: null,
};

function request(path: string, init: RequestInit = {}) {
  return app.request(`/v1/public/clubs/club-a${path}`, init);
}

beforeEach(() => {
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB_A }, { ...CLUB_B }],
    teams: [TEAM_U13M],
    matches: [MATCH_A, MATCH_B],
    matchDocuments: [DOCUMENT_A],
  });
});

describe("GET /v1/public/clubs/:clubSlug — aucune session requise", () => {
  it("renvoie les infos club minimales sans header Authorization", async () => {
    const res = await request("");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ slug: "club-a", name: "Club A Basket", logoUrl: null, accentColor: null, timezone: "Europe/Paris" });
  });

  it("404 pour un slug inconnu, jamais une erreur différente", async () => {
    const res = await app.request("/v1/public/clubs/club-inconnu/matches");
    expect(res.status).toBe(404);
  });
});

describe("GET /v1/public/clubs/:clubSlug/matches", () => {
  it("renvoie les matchs de CE club uniquement, jamais ceux d'un autre club", async () => {
    const res = await request("/matches");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { matches: { id: string }[] };
    expect(body.matches.map((m) => m.id)).toEqual(["match-a"]);
  });

  it("applique les mêmes filtres que la route authentifiée (homeAway)", async () => {
    const res = await request("/matches?homeAway=away");
    const body = (await res.json()) as { matches: unknown[] };
    expect(body.matches).toEqual([]);
  });
});

describe("GET /v1/public/clubs/:clubSlug/matches/:matchId", () => {
  it("renvoie le détail du match pour CE club", async () => {
    const res = await request("/matches/match-a");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string };
    expect(body.id).toBe("match-a");
  });

  it("une lecture « à vérifier » n'est jamais publiée : composition et statistiques vides, statut visible (processus e-Marque, 2026-10-06)", async () => {
    state.matches = [{ ...MATCH_A, status: "played", score_home: 52, score_away: 53, emarque_status: "needs_review" }, MATCH_B];

    const res = await request("/matches/match-a");

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.emarque.status).toBe("needs_review");
    expect(body.participants).toEqual([]);
    expect(body.stats).toEqual([]);
  });

  it("404 pour un match d'un AUTRE club, même id valide (jamais une fuite cross-tenant)", async () => {
    const res = await request("/matches/match-b");
    expect(res.status).toBe(404);
  });
});

describe("GET /v1/public/clubs/:clubSlug/matches/:matchId/documents", () => {
  it("liste les documents SANS jamais inclure d'URL de téléchargement, même si un document existe réellement (aucune fonction admin en public)", async () => {
    const res = await request("/matches/match-a/documents");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { documents: { id: string; downloadUrl: string | null }[] };
    expect(body.documents).toHaveLength(1);
    expect(body.documents[0]!.downloadUrl).toBeNull();
  });
});

describe("GET /v1/public/clubs/:clubSlug/matches/:matchId/derogation", () => {
  it("renvoie derogation: null en l'absence de vérification connue (jamais une erreur)", async () => {
    const res = await request("/matches/match-a/derogation");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ derogation: null });
  });
});

describe("Dérogations jamais exposées sans compte (retour du club, 2026-10-01)", () => {
  const CHECK = {
    id: "derog-a",
    club_id: CLUB_A.id,
    match_id: "match-a",
    numero: "15",
    etat: "Acceptée par l'organisme dirigeant",
    date_depot: "12/09/2026",
    date_derogation: null,
    date_rencontre: "03/10/2026",
    heure: "15:00",
    domicile: "Club A Basket",
    visiteur: "MEZE LOUPIAN",
    demandeur: "Domicile",
    motif: "Organisation journée",
    checked_at: "2026-09-30T09:57:26Z",
  };

  it("la liste publique renvoie derogationStatus: null même quand une dérogation existe", async () => {
    state.fbiDerogationChecks.push(CHECK);
    const res = await request("/matches");
    const body = (await res.json()) as { matches: { id: string; derogationStatus: unknown }[] };
    expect(body.matches.map((m) => m.derogationStatus)).toEqual([null]);
  });

  it("la route publique de dérogation renvoie toujours null, même quand une dérogation existe", async () => {
    state.fbiDerogationChecks.push(CHECK);
    const res = await request("/matches/match-a/derogation");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ derogation: null });
  });
});

describe("GET /v1/public/clubs/:clubSlug/teams", () => {
  it("renvoie les équipes de CE club pour le filtre de la liste", async () => {
    const res = await request("/teams");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { teams: { id: string }[] };
    expect(body.teams.map((t) => t.id)).toEqual(["team-u13m"]);
  });
});

describe("GET /v1/public/clubs/:clubSlug/standings — classements FFBB (retour du club, 2026-10-01)", () => {
  const STANDINGS = [
    { engagementFfbbId: "eng-a", teamName: "SC CLUB A - 1", logoUrl: null, position: 1, points: 10, played: 5, won: 5, lost: 0, draws: null, forfeits: 0, pointsFor: 400, pointsAgainst: 300, difference: 100, outOfRanking: false },
    { engagementFfbbId: "eng-x", teamName: "ADVERSAIRE - 1", logoUrl: null, position: 2, points: 8, played: 5, won: 3, lost: 2, draws: null, forfeits: 0, pointsFor: 350, pointsAgainst: 330, difference: 20, outOfRanking: false },
  ];

  it("renvoie les classements des seules poules où CE club est engagé, avec sa ligne marquée", async () => {
    state.competitions = [{ id: "comp-1", category_label: "U13", name: "Départementale U13 M" }];
    state.pools = [
      { id: "11111111-1111-4111-8111-111111111111", name: "Poule A", competition_id: "comp-1", standings: STANDINGS, standings_updated_at: "2026-10-01T03:00:00Z" },
      { id: "22222222-2222-4222-8222-222222222222", name: "Poule B", competition_id: "comp-1", standings: STANDINGS, standings_updated_at: null },
    ];
    state.engagements = [
      { club_id: CLUB_A.id, team_id: TEAM_U13M.id, ffbb_engagement_id: "eng-a", pool_id: "11111111-1111-4111-8111-111111111111" },
      { club_id: CLUB_B.id, team_id: "team-b", ffbb_engagement_id: "eng-b", pool_id: "22222222-2222-4222-8222-222222222222" },
    ];

    const res = await request("/standings");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { standings: { poolName: string; teamName: string; categoryLabel: string; competitionName: string; rows: { teamName: string; isClub: boolean }[] }[] };
    expect(body.standings).toHaveLength(1);
    expect(body.standings[0]).toMatchObject({ poolName: "Poule A", teamName: "U13 M", categoryLabel: "U13", competitionName: "Départementale U13 M" });
    expect(body.standings[0]!.rows.map((r) => [r.teamName, r.isClub])).toEqual([
      ["SC CLUB A - 1", true],
      ["ADVERSAIRE - 1", false],
    ]);
  });

  it("ignore une poule sans classement encore récupéré ou au format inattendu", async () => {
    state.competitions = [{ id: "comp-1", category_label: "U13", name: "D" }];
    state.pools = [{ id: "11111111-1111-4111-8111-111111111111", name: "Poule A", competition_id: "comp-1", standings: { inattendu: true }, standings_updated_at: null }];
    state.engagements = [{ club_id: CLUB_A.id, team_id: TEAM_U13M.id, ffbb_engagement_id: "eng-a", pool_id: "11111111-1111-4111-8111-111111111111" }];

    const body = (await (await request("/standings")).json()) as { standings: unknown[] };
    expect(body.standings).toEqual([]);
  });
});

describe("GET /v1/public/clubs/:clubSlug/teams/:teamId/calendar.ics — flux iCal", () => {
  const TEAM = "10000000-0000-4000-8000-000000000001";
  const OTHER_TEAM = "10000000-0000-4000-8000-000000000002";
  const CLUB_B_TEAM = "10000000-0000-4000-8000-000000000003";
  const UNKNOWN_TEAM = "10000000-0000-4000-8000-000000000009";
  const DAY_MS = 86_400_000;

  const daysFromNow = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString();
  const match = (id: string, days: number | null, patch: Partial<FakeMatchRow> = {}): FakeMatchRow => ({
    ...MATCH_A,
    id,
    team_id: TEAM,
    match_datetime: days === null ? null : daysFromNow(days),
    ...patch,
  });
  const uids = (ics: string) => [...ics.matchAll(/^UID:match-(.+)@ball-manager\.fr\r$/gm)].map((m) => m[1]);
  const withoutStamp = (ics: string) => ics.replace(/^DTSTAMP:.*\r\n/gm, "");
  const calendar = (teamId: string, init: RequestInit = {}) => request(`/teams/${teamId}/calendar.ics`, init);

  beforeEach(() => {
    state = makeFakeClubSupabaseState({
      clubs: [{ ...CLUB_A }, { ...CLUB_B }],
      teams: [
        { ...TEAM_U13M, id: TEAM },
        { ...TEAM_U13M, id: OTHER_TEAM, name: "U15 F", sexe: "F" },
        { ...TEAM_U13M, id: CLUB_B_TEAM, club_id: CLUB_B.id },
      ],
      matches: [
        match("recent", -29),
        match("next", 7),
        match("too-old", -31),
        match("undated", null),
        match("other-team", 7, { team_id: OTHER_TEAM }),
        match("other-club", 7, { club_id: CLUB_B.id, team_id: CLUB_B_TEAM }),
      ],
    });
  });

  it("répond 200 en text/calendar avec ses en-têtes", async () => {
    const res = await calendar(TEAM);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/calendar; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toBe('inline; filename="calendar.ics"');
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=900, s-maxage=3600, stale-while-revalidate=86400");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(res.headers.get("Vary") ?? "").not.toContain("Authorization");
    const body = await res.text();
    expect(body.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(body).toContain("X-WR-CALNAME:Club A Basket — U13 M\r\n");
    expect(body).toContain("URL:http://localhost:3000/public/club-a/matchs/next\r\n");
  });

  it("renvoie le même flux avec ou sans identifiants", async () => {
    const anonymous = await (await calendar(TEAM)).text();
    const identified = await calendar(TEAM, { headers: { Authorization: "Bearer test-token", "X-Personal-Link-Token": "test-token", Origin: "https://ailleurs.example.test" } });
    expect(identified.status).toBe(200);
    expect(withoutStamp(await identified.text())).toBe(withoutStamp(anonymous));
  });

  it("répond le même 404 pour un club inconnu et pour toute équipe introuvable", async () => {
    const responses = await Promise.all([
      app.request(`/v1/public/clubs/club-inconnu/teams/${TEAM}/calendar.ics`),
      calendar(UNKNOWN_TEAM),
      calendar("pas-un-uuid"),
      calendar(CLUB_B_TEAM),
    ]);
    const seen = await Promise.all(
      responses.map(async (r) => {
        const headers: [string, string][] = [];
        r.headers.forEach((value, name) => headers.push([name, value]));
        return { status: r.status, headers, body: await r.text() };
      }),
    );
    expect(seen[0]!.status).toBe(404);
    for (const other of seen.slice(1)) expect(other).toEqual(seen[0]);
  });

  it("contient les matchs datés de cette équipe depuis 30 jours, comme la liste publique", async () => {
    const ics = await (await calendar(TEAM)).text();
    expect(uids(ics)).toEqual(["recent", "next"]);

    const list = await request(`/matches?teamId=${TEAM}&from=${encodeURIComponent(daysFromNow(-30))}`);
    const { matches } = (await list.json()) as { matches: { id: string; matchDatetime: string | null }[] };
    expect(uids(ics)).toEqual(matches.filter((m) => m.matchDatetime).map((m) => m.id));
  });

  it("répond un calendrier sans événement pour une équipe sans match", async () => {
    state.matches = [];
    const res = await calendar(TEAM);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("VEVENT");
  });

  it("ne contient aucune donnée de personne", async () => {
    const person = { club_id: CLUB_A.id, match_id: "next", team_side: "home", licencie_id: null, role: "principal" };
    state.matchParticipants = [{ ...person, id: "p1", first_name: "SENTINEL_PLAYER", last_name: "SENTINEL_PLAYER" }];
    state.matchCoaches = [{ ...person, id: "c1", first_name: "SENTINEL_COACH", last_name: "SENTINEL_COACH" }];
    state.licencies = [{ id: "l1", club_id: CLUB_A.id, team_id: TEAM, first_name: "SENTINEL_PLAYER", last_name: "SENTINEL_COACH", email: "sentinel@example.test" } as never];
    Object.assign(state.matches[1]!, { coach: "SENTINEL_COACH", email: "sentinel@example.test" });

    const ics = await (await calendar(TEAM)).text();
    expect(uids(ics)).toContain("next");
    expect(ics).not.toMatch(/SENTINEL|sentinel@/);
  });
});
