import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow, type FakeMatchRow } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";
import { resetSignedPhotoCache } from "../../storage/licencie-photos.js";

/**
 * Inventaire des sorties de photo : toute route qui renvoie la photo d'un
 * licencié la donne signée ou `null`, jamais l'URL publique stockée. Une
 * nouvelle route qui renvoie `photoUrl` doit être ajoutée ici. Données fictives.
 */
let state: FakeClubSupabaseState;
let currentUserId = "admin";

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

const CLUB = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const TEAM = "11111111-1111-4111-8111-000000000015";
const PLAYED = "33333333-3333-4333-8333-00000000000a";
const NEXT = "33333333-3333-4333-8333-00000000000b";
const TRAINING = "55555555-5555-4555-8555-000000000001";
const KID = "44444444-4444-4444-8444-000000000001";
const MATE = "44444444-4444-4444-8444-000000000002";
const STAFF = "44444444-4444-4444-8444-000000000003";

const stored = (id: string) => `https://x.supabase.co/storage/v1/object/public/licencie-photos/${CLUB.id}/${id}/p.webp`;
const lic = (id: string, first: string, extra: Partial<FakeLicencieRow> = {}): FakeLicencieRow =>
  ({ id, club_id: CLUB.id, first_name: first, last_name: "Test", license_number: null, birth_date: "2012-01-01", email: null, phone: null, photo_url: stored(id), active: true, team_id: TEAM, category_label: "U15", sexe: "F", ...extra }) as FakeLicencieRow;
const match = (id: string, at: string, status: string, emarque: string): FakeMatchRow => ({ id, club_id: CLUB.id, numero: "1", journee: null, match_datetime: at, is_home: true, opponent_name: "AGDE", venue_raw_label: "Salle", score_home: null, score_away: null, status, emarque_status: emarque, team_id: TEAM, venue_id: null });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-05T08:00:00.000Z"));
  resetSignedPhotoCache();
  currentUserId = "admin";
  const participant = { id: "p1", club_id: CLUB.id, match_id: PLAYED, team_side: "home", jersey_number: "7", first_name: "Lina", last_name: "Test", is_captain: false, is_starter: true, licencie_id: KID };
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB }],
    teams: [{ id: TEAM, club_id: CLUB.id, name: "U15", sexe: "F", active: true }],
    memberships: [
      { id: "m-admin", club_id: CLUB.id, user_id: "admin", status: "active" },
      { id: "m-plain", club_id: CLUB.id, user_id: "plain", status: "active" },
    ],
    roles: [{ membership_id: "m-admin", role: "club_admin" }],
    matches: [match(PLAYED, "2026-10-03T13:00:00.000Z", "played", "imported"), match(NEXT, "2026-10-17T13:00:00.000Z", "scheduled", "not_applicable")],
    licencies: [lic(KID, "Lina"), lic(MATE, "Emma"), lic(STAFF, "Claire", { birth_date: "1990-01-01", team_id: null, public_admin: true, photo_url: null })],
  });
  state.publicTokens = [
    { id: "tok-kid", club_id: CLUB.id, licencie_id: KID, token_hash: hashPublicToken("token-kid"), email: null, created_at: "2026-10-01T00:00:00Z", revoked_at: null, revoked_by: null },
    { id: "tok-staff", club_id: CLUB.id, licencie_id: STAFF, token_hash: hashPublicToken("token-staff"), email: null, created_at: "2026-10-01T00:00:00Z", revoked_at: null, revoked_by: null },
  ];
  state.matchParticipants = [participant];
  state.playerMatchStats = [{ participant_id: "p1", club_id: CLUB.id, match_id: PLAYED, seconds_played: 600, points: 5, three_points_made: 1, two_points_interior_made: 1, two_points_exterior_made: 0, free_throws_made: 0, fouls_committed: 1, match_participants: participant }] as never;
  state.tableAssignments = [{ id: "ta1", club_id: CLUB.id, match_id: NEXT, role: "SCORER", licencie_id: MATE, created_by: null, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" }, { id: "ta0", club_id: CLUB.id, match_id: PLAYED, role: "SCORER", licencie_id: KID, created_by: null, created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" }] as never;
  state.trainingOccurrences = [{ id: TRAINING, club_id: CLUB.id, team_id: TEAM, series_id: null, series_date: null, starts_at: "2026-10-07T16:00:00.000Z", ends_at: "2026-10-07T17:30:00.000Z", club_venue_id: null, location_label: "Salle", status: "scheduled", cancel_reason: null, is_modified: false }] as never;
});
afterEach(() => vi.useRealTimers());

type Who = { account?: string; token?: string };
async function call(path: string, who: Who, method = "GET", body?: unknown) {
  currentUserId = who.account ?? "nobody";
  const res = await app.request(`/v1${path}`, {
    method,
    headers: { "content-type": "application/json", ...(who.account ? { authorization: "Bearer jwt" } : {}), ...(who.token ? { "x-personal-link-token": who.token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, cache: res.headers.get("cache-control"), raw: await res.text() };
}

const admin = `/clubs/${CLUB.id}`;
const open = "/public/clubs/club-a";

/** Toutes les photos (`photoUrl`) d'une réponse, à n'importe quelle profondeur. */
function photosIn(value: unknown): (string | null)[] {
  if (Array.isArray(value)) return value.flatMap(photosIn);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, v]) => (key === "photoUrl" ? [v as string | null] : photosIn(v)));
}

type Route = [label: string, method: string, path: string, body?: unknown];
const draft = { licencieIds: [KID, MATE], meetingAt: "2026-10-17T11:00:00.000Z", meetingPoint: "Parking" };

/** Séquence : les écritures préparent les lectures suivantes (brouillon, envoi, maillots). */
const teamLife = (base: string): Route[] => [
  ["ouverture des disponibilités", "POST", `${base}/matches/${NEXT}/availability/open`],
  ["relance", "POST", `${base}/matches/${NEXT}/remind`],
  ["brouillon de convocation", "PUT", `${base}/matches/${NEXT}/convocation/draft`, draft],
  ["envoi de convocation", "POST", `${base}/matches/${NEXT}/convocation/send`],
  ["affectation des maillots", "PUT", `${base}/matches/${NEXT}/laundry`, { licencieId: KID }],
  ["vie d'équipe du match", "GET", `${base}/matches/${NEXT}`],
  ["suggestions maillots", "GET", `${base}/matches/${NEXT}/laundry/suggestions`],
  ["détail d'un entraînement", "GET", `${base}/trainings/${TRAINING}`],
  ["page Équipe", "GET", `${base}/teams/${TEAM}/overview`],
];

const tables = (base: string): Route[] => [
  ["affectations", "GET", `${base}/table-assignments`],
  ["suggestions de table", "GET", `${base}/matches/${NEXT}/table-suggestions?role=TIMEKEEPER`],
  ["affectation d'un poste", "PUT", `${base}/matches/${NEXT}/table-assignments/TIMEKEEPER`, { licencieId: KID, ignoreMatchConflict: true }],
];

const adminRoutes: Route[] = [
  ["liste des licenciés", "GET", `${admin}/licencies`],
  ["fiche", "GET", `${admin}/licencies/${KID}`],
  ["mise à jour du profil", "PATCH", `${admin}/licencies/${KID}/profile`, { phone: "0600000000" }],
  ["détail d'un match", "GET", `${admin}/matches/${PLAYED}`],
  ...tables(admin),
  ...teamLife(`${admin}/team-life`),
];

const publicRoutes: Route[] = [
  ["détail d'un match (public)", "GET", `${open}/matches/${PLAYED}`],
  ["fiche publique", "GET", `${open}/players/${KID}`],
  ["classement des tables", "GET", `${open}/table-leaderboard`],
  ...tables(open),
  ...teamLife(`${open}/team-life`),
];

async function run(routes: Route[], who: Who, expected: "signed" | "none") {
  for (const [label, method, path, body] of routes) {
    const res = await call(path, who, method, body);
    expect([200, 201], `${label} : ${res.status} ${res.raw}`).toContain(res.status);
    expect(res.raw, label).not.toContain("/object/public/licencie-photos/");
    const photos = photosIn(JSON.parse(res.raw));
    expect(photos.length, `${label} : aucune personne dans la réponse`).toBeGreaterThan(0);
    const signed = photos.filter((url): url is string => url !== null);
    if (expected === "none") {
      expect(signed, label).toEqual([]);
    } else {
      expect(signed.length, `${label} : aucune photo signée`).toBeGreaterThan(0);
      for (const url of signed) expect(url, label).toContain("/object/sign/licencie-photos/");
      expect(res.cache, label).toBe("private, no-store");
    }
  }
}

describe("sorties de photo — espace club", () => {
  it("admin : photos signées, jamais l'URL stockée", async () => {
    await run(adminRoutes, { account: "admin" }, "signed");
  });

  it("membre sans équipe : aucune photo de mineur", async () => {
    await run([...adminRoutes.slice(0, 2), ...adminRoutes.slice(3, 4)], { account: "plain" }, "none");
  });
});

describe("sorties de photo — espace public", () => {
  it("lien personnel d'un admin : photos signées", async () => {
    await run(publicRoutes, { token: "token-staff" }, "signed");
  });

  it("lien personnel d'un joueur : photos de son équipe", async () => {
    await run(publicRoutes.slice(0, 4), { token: "token-kid" }, "signed");
  });

  it("anonyme : aucune photo", async () => {
    await run(publicRoutes.slice(0, 1).concat(publicRoutes.slice(2, 3)), {}, "none");
  });
});

describe("envoi et suppression", () => {
  const photo = { contentType: "image/webp", data: Buffer.from("image").toString("base64") };

  it("envoi : chemin seul en base, cache d'une heure, URL signée en réponse, ancienne photo supprimée", async () => {
    const res = await call(`${admin}/licencies/${KID}/photo`, { account: "admin" }, "POST", photo);
    expect(res.status).toBe(200);
    const saved = state.licencies.find((l) => l.id === KID)!.photo_url!;
    expect(saved).toMatch(new RegExp(`^${CLUB.id}/${KID}/[0-9a-f-]{36}\\.webp$`));
    expect(state.storageUploads).toEqual([{ bucket: "licencie-photos", path: saved, contentType: "image/webp", cacheControl: "3600" }]);
    expect((JSON.parse(res.raw) as { photoUrl: string }).photoUrl).toContain(`/object/sign/licencie-photos/${saved}?token=`);
    expect(res.cache).toBe("private, no-store");
    expect(state.storageRemovals).toEqual([{ bucket: "licencie-photos", paths: [`${CLUB.id}/${KID}/p.webp`] }]);
  });

  it.each([
    ["URL publique", stored(KID)],
    ["chemin seul", `${CLUB.id}/${KID}/p.webp`],
  ])("suppression (%s) : fichier retiré, `null`", async (_label, value) => {
    state.licencies = state.licencies.map((l) => (l.id === KID ? { ...l, photo_url: value } : l));
    const res = await call(`${admin}/licencies/${KID}/photo`, { account: "admin" }, "DELETE");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.raw)).toMatchObject({ photoUrl: null });
    expect(state.storageRemovals).toEqual([{ bucket: "licencie-photos", paths: [`${CLUB.id}/${KID}/p.webp`] }]);
  });
});

describe("signature par lot", () => {
  it.each([
    ["vie d'équipe du match", `${admin}/team-life/matches/${NEXT}`],
    ["affectations de table", `${admin}/table-assignments`],
    ["liste des licenciés", `${admin}/licencies`],
  ])("%s : un seul appel au stockage", async (_label, path) => {
    const res = await call(path, { account: "admin" });
    expect(res.status).toBe(200);
    expect(state.storageSignCalls).toHaveLength(1);
  });
});
describe("PATCH …/profile : photoUrl ignoré", () => {
  it.each([
    ["une URL quelconque", "https://example.test/autre.webp"],
    ["une URL signée", "https://x.supabase.co/storage/v1/object/sign/licencie-photos/a/b/c.webp?token=abc"],
    ["null", null],
  ])("%s : aucun effet en base", async (_label, photoUrl) => {
    const res = await call(`${admin}/licencies/${KID}/profile`, { account: "admin" }, "PATCH", { photoUrl, phone: "0600000001" });
    expect(res.status).toBe(200);
    expect(state.licencies.find((l) => l.id === KID)).toMatchObject({ photo_url: stored(KID), phone: "0600000001" });
  });
});
