import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";
import { resetRateLimits } from "../../security/rate-limit.js";

/**
 * Hotfix du 2026-12-09 : un lien de compte SANS PREUVE (source `request`) ne
 * donne aucun droit staff, même vers une fiche `public_admin` / coach /
 * coordinateur. Il garde l'accès « membre » ordinaire. Un lien fort ou le
 * lien personnel du vrai titulaire gardent tous leurs droits. Données fictives.
 */
let state: FakeClubSupabaseState;
const users: Record<string, string> = { faible: "faible@example.test", fort: "fort@example.test", famille: "famille@example.test", valide: "valide@example.test" };

vi.mock("../../auth/jwt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/jwt.js")>();
  return {
    ...actual,
    verifyAccessToken: vi.fn(async (token: string) => {
      const id = token.replace(/^jwt-/, "");
      if (!users[id]) throw new Error("jeton invalide");
      return { id, email: users[id], emailConfirmed: true };
    }),
  };
});

vi.mock("../../db/client.js", () => ({
  createUserSupabaseClient: () => buildFakeClubSupabase(state),
  createServiceSupabaseClient: () => buildFakeClubSupabase(state),
  createAnonSupabaseClient: () => ({}),
}));

const { app } = await import("../../app.js");
const { canManagePublicTables, canManagePublicDerogations } = await import("../public-tables/routes.js");
const { loadLicencieActor } = await import("../derogation-requests/service.js");
const { actorFromLicencie } = await import("../trainings/actor.js");

const CLUB = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const STAFF = "44444444-4444-4444-8444-000000000001";
const KID = "44444444-4444-4444-8444-000000000002";
const TEAM = "66666666-6666-4666-8666-000000000001";
const STAFF_TOKEN = "staff-token-0123456789";

function lic(id: string, firstName: string, extra: Partial<FakeLicencieRow> = {}): FakeLicencieRow {
  return { id, club_id: CLUB.id, first_name: firstName, last_name: "MARTIN", license_number: null, birth_date: "1985-01-01", email: null, phone: null, photo_url: null, active: true, team_id: null, ...extra } as FakeLicencieRow;
}

const base = `/v1/public/clubs/club-a`;
const get = (path: string, as?: string, headers: Record<string, string> = {}) => app.request(`${base}${path}`, { headers: { ...(as ? { authorization: `Bearer jwt-${as}` } : {}), ...headers } });
const post = (path: string, body: unknown, as: string) => app.request(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer jwt-${as}` }, body: JSON.stringify(body) });
const json = async <T>(res: Response) => (await res.json()) as T;
const link = (userId: string, licencieId: string, source: string) => state.accountLinks.push({ id: `l-${userId}-${licencieId}`, club_id: CLUB.id, user_id: userId, licencie_id: licencieId, status: "active", source });
const db = () => buildFakeClubSupabase(state);

beforeEach(() => {
  resetRateLimits();
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB }],
    teams: [{ id: TEAM, club_id: CLUB.id, name: "U15", sexe: "M" }],
    licencies: [lic(STAFF, "Staff", { public_admin: true, public_coach: true, public_coordinator: true, coached_team_ids: [TEAM] }), lic(KID, "Enfant", { birth_date: "2012-01-01", team_id: TEAM })],
    memberships: [],
    roles: [],
    authUsers: Object.entries(users).map(([id, email]) => ({ id, email })),
  });
  // Liens déjà présents en base, comme ceux que la migration a laissés en prod.
  link("faible", STAFF, "request");
  link("fort", STAFF, "personal_link");
  link("famille", STAFF, "request");
  link("valide", STAFF, "admin");
  link("famille", KID, "personal_link");
  state.publicTokens.push({ id: "tok-staff", club_id: CLUB.id, licencie_id: STAFF, token_hash: hashPublicToken(STAFF_TOKEN), email: null, revoked_at: null } as never);
});

describe("lieu 2 + /me : isClubAdmin, gestion des dérogations et des tables", () => {
  it("lien faible : aucun droit staff", async () => {
    const body = await json<{ isClubAdmin: boolean; derogationRequests: { canCreate: boolean; canManage: boolean }; tables: { canManage: boolean } }>(await get("/me", "faible"));
    expect(body.isClubAdmin).toBe(false);
    expect(body.derogationRequests).toEqual({ canCreate: false, canManage: false });
    expect(body.tables.canManage).toBe(false);
  });

  it("sentinelle : lien fort → droits intacts", async () => {
    const body = await json<{ isClubAdmin: boolean; derogationRequests: { canCreate: boolean; canManage: boolean }; tables: { canManage: boolean } }>(await get("/me", "fort"));
    expect(body.isClubAdmin).toBe(true);
    expect(body.derogationRequests).toEqual({ canCreate: true, canManage: true });
    expect(body.tables.canManage).toBe(true);
  });

  it("routes de gestion : refusées au lien faible avec les codes habituels, ouvertes au lien fort", async () => {
    const derogations = await get("/derogations", "faible");
    expect(derogations.status).toBe(403);
    expect((await json<{ error: { code: string } }>(derogations)).error.code).toBe("CLUB_ADMIN_REQUIRED");
    const respond = await post("/derogations/d1/respond", { decision: "accepted" }, "faible");
    expect(respond.status).toBe(403);
    expect((await json<{ error: { code: string } }>(respond)).error.code).toBe("CLUB_ADMIN_REQUIRED");
    const suggestions = await get("/matches/m1/table-suggestions?role=SCORER", "faible");
    expect(suggestions.status).toBe(403);
    expect((await json<{ error: { code: string } }>(suggestions)).error.code).toBe("TABLES_MANAGER_REQUIRED");
    expect((await get("/derogations", "fort")).status).toBe(200);
  });

  it("fonctions de droits : faible → faux, fort → vrai", async () => {
    expect(await canManagePublicTables(db(), CLUB.id, { id: STAFF, weakLink: true })).toBe(false);
    expect(await canManagePublicDerogations(db(), CLUB.id, { id: STAFF, weakLink: true })).toBe(false);
    expect(await canManagePublicTables(db(), CLUB.id, { id: STAFF, weakLink: false })).toBe(true);
    expect(await canManagePublicDerogations(db(), CLUB.id, { id: STAFF, weakLink: false })).toBe(true);
  });
});

describe("lieu 1 : demandes de dérogation (loadLicencieActor)", () => {
  it("lien faible : 403 sur le contexte et la liste, aucune demande d'autrui", async () => {
    const ctx = await get("/derogation-requests/context", "faible");
    expect(ctx.status).toBe(403);
    expect((await json<{ error: { code: string } }>(ctx)).error.code).toBe("DEROGATION_ROLE_REQUIRED");
    const list = await get("/derogation-requests", "faible");
    expect(list.status).toBe(403);
    expect(await json(list)).not.toHaveProperty("requests");
  });

  it("sentinelle : lien fort → contexte et liste ouverts, droits de gestion", async () => {
    const ctx = await get("/derogation-requests/context", "fort");
    expect(ctx.status).toBe(200);
    expect(await json(ctx)).toMatchObject({ canCreate: true, canManage: true });
    expect((await get("/derogation-requests", "fort")).status).toBe(200);
  });

  it("acteur : faible → aucun rôle ni identité de compte ; fort → rôles", async () => {
    const weak = await loadLicencieActor(db(), CLUB.id, { id: STAFF, weakLink: true });
    expect(weak.roles).toEqual([]);
    expect(weak.userId).toBeNull();
    const strong = await loadLicencieActor(db(), CLUB.id, { id: STAFF, weakLink: false });
    expect(strong.roles.map((r) => r.role).sort()).toEqual(["club_admin", "coach", "correspondant_club"]);
  });
});

describe("acteur sans identité de compte (userId null) : aucun chemin ne plante", () => {
  const routes: [string, string][] = [
    ["GET", "/derogation-requests/context"],
    ["GET", "/derogation-requests"],
    ["GET", "/derogation-requests/r1"],
    ["POST", "/derogation-requests"],
    ["POST", "/derogation-requests/r1/messages"],
    ["POST", "/derogation-requests/r1/actions"],
    ["DELETE", "/derogation-requests/r1"],
    ["POST", "/derogation-requests/r1/proposals"],
    ["POST", "/derogation-requests/r1/official"],
    ["GET", "/derogation-requests/availability?matchId=m1"],
    ["GET", "/derogation-requests/slot-check?matchId=m1"],
  ];
  it.each(routes)("lien faible : %s %s → 403 propre, jamais 500", async (method, path) => {
    const res = await app.request(`${base}${path}`, { method, headers: { "content-type": "application/json", authorization: "Bearer jwt-faible" }, body: method === "GET" || method === "DELETE" ? undefined : "{}" });
    expect(res.status).toBe(403);
    expect((await json<{ error: { code: string } }>(res)).error.code).toBe("DEROGATION_ROLE_REQUIRED");
  });
});

describe("lieu 3 : entraînements (actorFromLicencie, tokenCtx, peopleOf)", () => {
  it("acteur : faible → ni admin ni équipes coachées ; fort → admin et équipes", async () => {
    const weak = await actorFromLicencie(db(), CLUB.id, { id: STAFF, weakLink: true });
    expect(weak).toMatchObject({ isAdmin: false, coachTeamList: [] });
    expect([...weak.coachTeamIds]).toEqual([]);
    const strong = await actorFromLicencie(db(), CLUB.id, { id: STAFF, weakLink: false });
    expect(strong).toMatchObject({ isAdmin: true, coachTeamList: [TEAM] });
  });

  it("action-center (compte multi-licenciés) : la personne en lien faible n'apporte aucune équipe coachée, l'enfant garde son équipe", async () => {
    const res = await post("/team-life/action-center", { tokens: [`as:${STAFF}`, `as:${KID}`] }, "famille");
    expect(res.status).toBe(200);
    const body = await json<{ people: { licencieId: string; team: unknown; coachTeams: unknown[] }[] }>(res);
    const staff = body.people.find((p) => p.licencieId === STAFF)!;
    const kid = body.people.find((p) => p.licencieId === KID)!;
    expect(staff.coachTeams).toEqual([]);
    expect(kid.team).toEqual(expect.objectContaining({ id: TEAM }));
  });

  it("sentinelle : action-center avec un lien fort → équipes coachées présentes", async () => {
    const res = await post("/team-life/action-center", { tokens: [`as:${STAFF}`] }, "fort");
    const body = await json<{ people: { licencieId: string; coachTeams: { id: string }[] }[] }>(res);
    expect(body.people[0]!.coachTeams.map((t) => t.id)).toEqual([TEAM]);
  });
});

describe("lieu 4 : tâches coach, administration depuis l'espace public", () => {
  it("lien faible : 403 NOT_CLUB_ADMIN ; lien fort : 200", async () => {
    const weak = await get("/coach-tasks/admin", "faible");
    expect(weak.status).toBe(403);
    expect((await json<{ error: { code: string } }>(weak)).error.code).toBe("NOT_CLUB_ADMIN");
    expect((await get("/coach-tasks/admin", "fort")).status).toBe(200);
  });
});

describe("lieu 5 : accueil", () => {
  it("lien faible : accès membre (200) sans rôles ni équipes coachées", async () => {
    const res = await get("/home", "faible");
    expect(res.status).toBe(200);
    const body = await json<{ roles: Record<string, boolean>; teams: { relation: string }[] }>(res);
    expect(body.roles).toEqual({ coach: false, coordinator: false, admin: false });
    expect(body.teams.filter((t) => t.relation === "COACH")).toEqual([]);
  });

  it("sentinelle : lien fort → rôles et équipes coachées", async () => {
    const body = await json<{ roles: Record<string, boolean>; teams: { relation: string }[] }>(await get("/home", "fort"));
    expect(body.roles).toEqual({ coach: true, coordinator: true, admin: true });
    expect(body.teams.some((t) => t.relation === "COACH")).toBe(true);
  });
});

describe("lieu 6 : checklist des coachs", () => {
  it("lien faible : pas coach ; lien fort : coach", async () => {
    expect((await json<{ isCoach: boolean }>(await get("/coach-tasks", "faible"))).isCoach).toBe(false);
    expect((await json<{ isCoach: boolean }>(await get("/coach-tasks", "fort"))).isCoach).toBe(true);
  });
});

describe("source `admin` (rattachement validé par le club, scripts de reprise) : traitée comme forte", () => {
  it("un lien `admin` vers une fiche staff garde tous ses droits", async () => {
    const me = await json<{ isClubAdmin: boolean; derogationRequests: { canManage: boolean }; tables: { canManage: boolean } }>(await get("/me", "valide"));
    expect(me).toMatchObject({ isClubAdmin: true, derogationRequests: { canManage: true }, tables: { canManage: true } });
    expect((await get("/derogations", "valide")).status).toBe(200);
    expect((await get("/coach-tasks/admin", "valide")).status).toBe(200);
    expect((await get("/derogation-requests/context", "valide")).status).toBe(200);
    expect((await json<{ roles: Record<string, boolean> }>(await get("/home", "valide"))).roles).toEqual({ coach: true, coordinator: true, admin: true });
  });
});

describe("le vrai titulaire garde ses droits quand un inconnu se rattache à sa fiche", () => {
  it("lien personnel de la fiche staff : droits intacts malgré le lien `request` d'un autre compte", async () => {
    const headers = { "x-personal-link-token": STAFF_TOKEN };
    const me = await json<{ isClubAdmin: boolean; tables: { canManage: boolean } }>(await get("/me", undefined, headers));
    expect(me.isClubAdmin).toBe(true);
    expect(me.tables.canManage).toBe(true);
    expect((await get("/coach-tasks/admin", undefined, headers)).status).toBe(200);
    expect((await get("/derogation-requests/context", undefined, headers)).status).toBe(200);
  });
});

describe("accès membre ordinaire conservé", () => {
  it("lien faible : /me répond 200 avec l'identité de la fiche", async () => {
    const res = await get("/me", "faible");
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ licencie: { id: STAFF } });
  });
});
