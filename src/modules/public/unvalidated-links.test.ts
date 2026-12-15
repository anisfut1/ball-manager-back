import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { resetRateLimits } from "../../security/rate-limit.js";
import { pushTargets } from "../push/service.js";

/**
 * Un lien de compte non validé par le club (`pending`, ou `request` hérité
 * encore actif) ne voit rien de plus qu'un visiteur anonyme, y compris sur la
 * fiche qu'il demande à suivre. Données fictives.
 */
let state: FakeClubSupabaseState;
const users: Record<string, string> = { faible: "faible@example.test", attente: "attente@example.test", fort: "fort@example.test", mixte: "mixte@example.test", inconnu: "inconnu@example.test" };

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

const CLUB = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const FOLLOWED = "44444444-4444-4444-8444-000000000001";
const OTHER = "44444444-4444-4444-8444-000000000002";
const MINE = "44444444-4444-4444-8444-000000000003";
const TEAM = "66666666-6666-4666-8666-000000000001";
const ID = "77777777-7777-4777-8777-000000000001";
const PHOTO = "https://example.test/photo-sentinelle.webp";
const SENTINELS = ["Suivisentinelle", "Autrisentinelle", "photo-sentinelle"];

function lic(id: string, firstName: string, lastName: string): FakeLicencieRow {
  return { id, club_id: CLUB.id, first_name: firstName, last_name: lastName, license_number: null, birth_date: "2012-01-01", email: null, phone: null, photo_url: PHOTO, active: true, team_id: TEAM } as FakeLicencieRow;
}

const link = (userId: string, licencieId: string, source: string, status = "active") => state.accountLinks.push({ id: `l-${userId}-${licencieId}`, club_id: CLUB.id, user_id: userId, licencie_id: licencieId, status, source });

beforeEach(() => {
  resetRateLimits();
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB }],
    teams: [{ id: TEAM, club_id: CLUB.id, name: "U15", sexe: "M" }],
    licencies: [lic(FOLLOWED, "Lina", "Suivisentinelle"), lic(OTHER, "Hugo", "Autrisentinelle"), lic(MINE, "Noa", "Prouve")],
    memberships: [],
    roles: [],
    authUsers: Object.entries(users).map(([id, email]) => ({ id, email })),
  });
  link("faible", FOLLOWED, "request");
  link("attente", FOLLOWED, "request", "pending");
  link("fort", FOLLOWED, "personal_link");
  link("mixte", FOLLOWED, "request");
  link("mixte", MINE, "personal_link");
});

const base = "/v1/public/clubs/club-a";
function call(method: string, path: string, user: string, body?: unknown, headers: Record<string, string> = {}) {
  return app.request(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer jwt-${user}`, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const errorCode = async (res: Response) => ((await res.json()) as { error?: { code: string } }).error?.code;
const writes = () => JSON.stringify([state.tableAssignments, state.accountLinks, state.licencies, state.claimRequests, state.publicTokens]);

/** Routes qui agissent au nom d'une personne suivie : refusées à un compte sans lien validé. `[méthode, chemin déclaré, requête, corps]`. */
const LINKED: [string, string, string, unknown?][] = [
  ["GET", "/me", "/me"],
  ["GET", "/home", "/home"],
  ["GET", "/table-assignments", "/table-assignments"],
  ["PUT", "/matches/:matchId/table-assignments/:role", `/matches/${ID}/table-assignments/SCORER`],
  ["DELETE", "/matches/:matchId/table-assignments/:role", `/matches/${ID}/table-assignments/SCORER`],
  ["GET", "/matches/:matchId/table-suggestions", `/matches/${ID}/table-suggestions?role=SCORER`],
  ["PUT", "/matches/:matchId/referee-status", `/matches/${ID}/referee-status`, { noRefereeNeeded: true }],
  ["GET", "/derogations", "/derogations"],
  ["POST", "/derogations/:derogationId/respond", `/derogations/${ID}/respond`, { decision: "accepted" }],
  ["POST", "/matches/:matchId/derogation/create", `/matches/${ID}/derogation/create`, { motif: "Motif", modifierDate: false, modifierHoraire: true, horaire: "18:00", inverserRencontre: false, inverserEquipe: false, modifierSalle: false }],
  ["GET", "/derogation-requests/context", "/derogation-requests/context"],
  ["GET", "/derogation-requests/availability", `/derogation-requests/availability?matchId=${ID}`],
  ["GET", "/derogation-requests/slot-check", `/derogation-requests/slot-check?matchId=${ID}`],
  ["GET", "/derogation-requests", "/derogation-requests"],
  ["GET", "/derogation-requests/:requestId", `/derogation-requests/${ID}`],
  ["POST", "/derogation-requests", "/derogation-requests", {}],
  ["POST", "/derogation-requests/:requestId/messages", `/derogation-requests/${ID}/messages`, {}],
  ["POST", "/derogation-requests/:requestId/actions", `/derogation-requests/${ID}/actions`, {}],
  ["DELETE", "/derogation-requests/:requestId", `/derogation-requests/${ID}`],
  ["POST", "/derogation-requests/:requestId/proposals", `/derogation-requests/${ID}/proposals`, {}],
  ["POST", "/derogation-requests/:requestId/official", `/derogation-requests/${ID}/official`, {}],
  ["GET", "/coach-tasks", "/coach-tasks"],
  ["PUT", "/coach-tasks/:taskId/done", `/coach-tasks/${ID}/done`, {}],
  ["DELETE", "/coach-tasks/:taskId/done", `/coach-tasks/${ID}/done`],
  ["GET", "/coach-tasks/admin", "/coach-tasks/admin"],
  ["GET", "/coach-tasks/admin/history", "/coach-tasks/admin/history"],
  ["POST", "/coach-tasks/admin", "/coach-tasks/admin", {}],
  ["PATCH", "/coach-tasks/admin/:taskId", `/coach-tasks/admin/${ID}`, {}],
  ["DELETE", "/coach-tasks/admin/:taskId", `/coach-tasks/admin/${ID}`],
  ["GET", "/team-life/teams/:teamId/overview", `/team-life/teams/${TEAM}/overview`],
  ["GET", "/team-life/teams/:teamId/training-series", `/team-life/teams/${TEAM}/training-series`],
  ["POST", "/team-life/teams/:teamId/training-series", `/team-life/teams/${TEAM}/training-series`, {}],
  ["PATCH", "/team-life/training-series/:seriesId", `/team-life/training-series/${ID}`, {}],
  ["DELETE", "/team-life/training-series/:seriesId", `/team-life/training-series/${ID}`],
  ["GET", "/team-life/teams/:teamId/trainings", `/team-life/teams/${TEAM}/trainings`],
  ["GET", "/team-life/trainings/:occurrenceId", `/team-life/trainings/${ID}`],
  ["PATCH", "/team-life/trainings/:occurrenceId", `/team-life/trainings/${ID}`, {}],
  ["POST", "/team-life/trainings/:occurrenceId/cancel", `/team-life/trainings/${ID}/cancel`, {}],
  ["POST", "/team-life/trainings/:occurrenceId/remind", `/team-life/trainings/${ID}/remind`],
  ["POST", "/team-life/trainings/:occurrenceId/restore", `/team-life/trainings/${ID}/restore`],
  ["PUT", "/team-life/trainings/:occurrenceId/response", `/team-life/trainings/${ID}/response`, { response: "ABSENT" }],
  ["PUT", "/team-life/trainings/:occurrenceId/attendance/:licencieId", `/team-life/trainings/${ID}/attendance/${OTHER}`, { status: "ABSENT" }],
  ["GET", "/team-life/matches/:matchId", `/team-life/matches/${ID}`],
  ["POST", "/team-life/matches/:matchId/availability/open", `/team-life/matches/${ID}/availability/open`],
  ["POST", "/team-life/matches/:matchId/remind", `/team-life/matches/${ID}/remind`],
  ["PUT", "/team-life/matches/:matchId/convocation/draft", `/team-life/matches/${ID}/convocation/draft`, {}],
  ["POST", "/team-life/matches/:matchId/convocation/preview", `/team-life/matches/${ID}/convocation/preview`],
  ["POST", "/team-life/matches/:matchId/convocation/send", `/team-life/matches/${ID}/convocation/send`],
  ["PUT", "/team-life/matches/:matchId/availability/response", `/team-life/matches/${ID}/availability/response`, { response: "UNAVAILABLE" }],
  ["PUT", "/team-life/matches/:matchId/convocation/response", `/team-life/matches/${ID}/convocation/response`, { response: "DECLINED" }],
  ["GET", "/team-life/matches/:matchId/laundry/suggestions", `/team-life/matches/${ID}/laundry/suggestions`],
  ["PUT", "/team-life/matches/:matchId/laundry", `/team-life/matches/${ID}/laundry`, { licencieId: OTHER }],
  ["DELETE", "/team-life/matches/:matchId/laundry", `/team-life/matches/${ID}/laundry`],
  ["POST", "/team-life/matches/:matchId/laundry/seen", `/team-life/matches/${ID}/laundry/seen`],
];

/** Routes qui n'agissent pas au nom d'une personne suivie : ouvertes à tous, réduites pour l'anonyme, ou gestion du compte. */
const OTHER_ROUTES = [
  "GET ",
  "GET /licencies",
  "POST /licencies/search",
  "POST /licencies/:licencieId/request-link",
  "POST /access-requests",
  "GET /teams",
  "GET /matches",
  "GET /matches/:matchId",
  "GET /matches/:matchId/documents",
  "GET /matches/:matchId/derogation",
  "GET /standings",
  "GET /teams/:teamId/calendar.ics",
  "GET /table-leaderboard",
  "GET /players/:licencieId",
  "POST /team-life/action-center",
  "POST /team-life/planning",
  "POST /polls/:pollId",
  "POST /polls/:pollId/respond",
  "POST /team-polls",
  "POST /team-polls/list",
  "POST /team-polls/:pollId/results",
  "POST /team-polls/:pollId/recipients",
  "POST /team-polls/:pollId/close",
  "POST /team-polls/:pollId/reopen",
  "POST /team-polls/:pollId/delete",
  "POST /team-polls/:pollId/remind",
  "GET /account",
  "POST /account/links",
  "POST /account/links/device-session",
  "DELETE /account/links/:licencieId",
  "DELETE /account",
  "POST /account/invites",
  "POST /account/invites/accept",
  "PUT /account/push-token",
  "POST /account/push-token/remove",
  "POST /account/push-test",
];

describe("inventaire des routes publiques d'un club", () => {
  it("toute route est classée : une route ajoutée sans décision fait échouer ce test", () => {
    const prefix = "/v1/public/clubs/:clubSlug";
    const declared = new Set(
      app.routes
        .filter((r) => r.method !== "ALL" && (r.path === prefix || r.path.startsWith(`${prefix}/`)))
        .map((r) => `${r.method} ${r.path.slice(prefix.length)}`)
        .filter((key) => !key.includes(" /auth/")),
    );
    const classified = new Set([...LINKED.map(([method, path]) => `${method} ${path}`), ...OTHER_ROUTES]);
    expect([...declared].filter((key) => !classified.has(key))).toEqual([]);
    expect([...classified].filter((key) => !declared.has(key))).toEqual([]);
  });
});

describe.each(["faible", "attente"])("compte sans lien validé (%s)", (user) => {
  it.each(LINKED)("%s %s → 403 LINK_REQUIRES_CLUB_VALIDATION, aucune donnée, aucune écriture", async (method, _path, url, body) => {
    const before = writes();
    const res = await call(method, url, user, body);
    const text = await res.text();
    expect(res.status).toBe(403);
    expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe("LINK_REQUIRES_CLUB_VALIDATION");
    for (const s of SENTINELS) expect(text).not.toContain(s);
    expect(writes()).toBe(before);
  });

  it.each(["/team-life/action-center", "/team-life/planning"])("POST %s : réponse vide", async (path) => {
    const res = await call("POST", path, user, { tokens: [`as:${FOLLOWED}`] });
    const text = await res.text();
    expect(res.status).toBe(200);
    const body = JSON.parse(text) as { people?: unknown[]; actions?: unknown[]; upcoming?: unknown[]; events?: unknown[] };
    expect([...(body.people ?? []), ...(body.actions ?? []), ...(body.upcoming ?? []), ...(body.events ?? [])]).toEqual([]);
    for (const s of SENTINELS) expect(text).not.toContain(s);
  });

  it("GET /account : en attente, initiale seulement, sans équipe", async () => {
    const res = await call("GET", "/account", user);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { people: unknown[] }).people).toEqual([{ licencieId: FOLLOWED, firstName: "Lina", lastName: "S.", teamId: null, status: "pending" }]);
  });

  it("ne peut inviter personne : le code existant est conservé", async () => {
    const res = await call("POST", "/account/invites", user, { licencieId: FOLLOWED });
    expect(res.status).toBe(403);
  });
});

describe("compte mixte et témoins", () => {
  it("accès normal pour la personne prouvée, refus pour l'autre", async () => {
    expect((await call("GET", "/me", "mixte")).status).toBe(200);
    expect((await call("GET", "/me", "mixte", undefined, { "x-bm-as": MINE })).status).toBe(200);
    const weak = await call("GET", "/me", "mixte", undefined, { "x-bm-as": FOLLOWED });
    expect(weak.status).toBe(403);
    expect(await errorCode(weak)).toBe("LINK_REQUIRES_CLUB_VALIDATION");
  });

  it("témoin : un lien fort garde ses accès", async () => {
    expect((await call("GET", "/me", "fort")).status).toBe(200);
    expect((await call("GET", "/home", "fort")).status).toBe(200);
    expect((await call("GET", "/table-assignments", "fort")).status).toBe(200);
    expect((await call("GET", `/team-life/teams/${TEAM}/overview`, "fort")).status).toBe(200);
  });

  it("un compte sans aucun lien garde ses codes habituels", async () => {
    const res = await call("GET", "/me", "inconnu");
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe("NO_LINKED_LICENCIE");
  });
});

describe("notifications", () => {
  it("les comptes sans lien validé ne sont pas destinataires", async () => {
    const asked: string[][] = [];
    const db = buildFakeClubSupabase(state) as unknown as { rpc: (fn: string, args: { p_user_ids: string[] }) => unknown };
    db.rpc = (_fn, args) => {
      asked.push([...args.p_user_ids].sort());
      return Promise.resolve({ data: [], error: null });
    };
    await pushTargets(db as never, CLUB.id, [FOLLOWED]);
    expect(asked).toEqual([["fort"]]);
  });
});
