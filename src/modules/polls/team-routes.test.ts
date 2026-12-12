import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";
import { resetRateLimits } from "../../security/rate-limit.js";
import type { PollDto } from "../../contracts/polls.js";

/** Sondages d'équipe côté coach (espace public). Données fictives. */
let state: FakeClubSupabaseState;
const users: Record<string, string> = { coachacct: "coachacct@example.test", req: "req@example.test", p1acct: "p1acct@example.test" };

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

const notifyMock = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined));
vi.mock("../push/service.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../push/service.js")>()), notify: notifyMock }));

const { app } = await import("../../app.js");

const CLUB_A = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const CLUB_B = { ...CLUB_A, id: "bbbbbbbb-0000-0000-0000-000000000000", slug: "club-b", name: "Club B", ffbb_club_id: "B1" };
const U15F = "11111111-1111-4111-8111-000000000015";
const U13M = "11111111-1111-4111-8111-000000000013";
const U11M = "11111111-1111-4111-8111-000000000011";

const COACH15 = "66666666-6666-4666-8666-0000000000c5"; // coache l'U15F, ne joue pas
const COACH13 = "66666666-6666-4666-8666-0000000000c3"; // coache l'U13M
const COACH_BOTH = "66666666-6666-4666-8666-0000000000c8"; // coache l'U15F et l'U13M
const COACH_PLAYER = "66666666-6666-4666-8666-0000000000c6"; // joue ET coache l'U15F : jamais destinataire
const ADMIN = "66666666-6666-4666-8666-0000000000ad";
const P1 = "66666666-6666-4666-8666-000000000001";
const P2 = "66666666-6666-4666-8666-000000000002";
const P3 = "66666666-6666-4666-8666-000000000003";
const P4 = "66666666-6666-4666-8666-000000000004"; // U11M, jamais joignable
const ZOE = "66666666-6666-4666-8666-0000000000bb"; // autre club

const tokenOf = (id: string) => `lien-${id}-0123456789`;
const NOW = new Date("2026-10-05T08:00:00.000Z");
const inDays = (n: number) => new Date(NOW.getTime() + n * 86_400_000).toISOString();
const json = async <T>(res: Response) => (await res.json()) as T;
const errorOf = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

function lic(id: string, firstName: string, extra: Record<string, unknown> = {}): FakeLicencieRow {
  return { id, club_id: CLUB_A.id, first_name: firstName, last_name: "Martin", license_number: null, birth_date: null, email: null, phone: null, photo_url: null, active: true, team_id: null, ...extra } as FakeLicencieRow;
}

const call = (path: string, body: unknown, headers: Record<string, string> = {}, clubSlug = "club-a") =>
  app.request(`/v1/public/clubs/${clubSlug}/team-polls${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const asUser = (user: string) => ({ authorization: `Bearer jwt-${user}` });
const input = (who: string, extra: Record<string, unknown> = {}) => ({ tokens: [tokenOf(who)], teamIds: [U15F], question: "Qui vient au tournoi ?", answerType: "single", options: ["Oui", "Non"], closesAt: inDays(5), ...extra });
const create = (who: string, extra: Record<string, unknown> = {}) => call("", input(who, extra));
const notifications = () => notifyMock.mock.calls.map((c) => c[1] as { kind: string; title: string; body: string; licencieIds: string[] });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  resetRateLimits();
  notifyMock.mockClear();
  const link = (user: string, licencieId: string, source: string) => ({ id: `${user}-${licencieId}`, club_id: CLUB_A.id, user_id: user, licencie_id: licencieId, status: "active", source, created_at: "2026-01-01T00:00:00Z" });
  const coach = (id: string, teams: string[], extra: Record<string, unknown> = {}) => lic(id, `Coach-${id.slice(-2)}`, { public_coach: true, coached_team_ids: teams, ...extra });
  const everyone = [COACH15, COACH13, COACH_BOTH, COACH_PLAYER, ADMIN, P1, P2, P3, P4];
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB_A }, { ...CLUB_B }],
    teams: [
      { id: U15F, club_id: CLUB_A.id, name: "U15", category: "U15", sexe: "F", numero_equipe: "1", active: true },
      { id: U13M, club_id: CLUB_A.id, name: "U13", category: "U13", sexe: "M", numero_equipe: "1", active: true },
      { id: U11M, club_id: CLUB_A.id, name: "U11", category: "U11", sexe: "M", numero_equipe: "1", active: true },
    ],
    licencies: [
      coach(COACH15, [U15F]),
      coach(COACH13, [U13M]),
      coach(COACH_BOTH, [U15F, U13M]),
      coach(COACH_PLAYER, [U15F], { team_id: U15F }),
      lic(ADMIN, "Admin", { public_admin: true }),
      lic(P1, "Joueur1", { team_id: U15F, email: "fuite@example.test", phone: "0600000000", license_number: "LIC-SENTINELLE" }),
      lic(P2, "Joueur2", { team_id: U15F }),
      lic(P3, "Joueur3", { team_id: U13M }),
      lic(P4, "Joueur4", { team_id: U11M }),
      { ...lic(ZOE, "Zoé"), club_id: CLUB_B.id } as FakeLicencieRow,
    ],
    // Joignables : tous, sauf P4 (aucun lien de compte ni session).
    accountLinks: [...everyone.filter((id) => id !== P4).map((id) => link(`u-${id}`, id, "personal_link")), link("coachacct", COACH15, "personal_link"), link("req", COACH15, "request"), link("p1acct", P1, "personal_link")],
    publicTokens: everyone.map((id) => ({ id: `tok-${id}`, club_id: CLUB_A.id, licencie_id: id, token_hash: hashPublicToken(tokenOf(id)), email: null, created_at: "2026-01-01T00:00:00Z", revoked_at: null, revoked_by: null })),
  } as Partial<FakeClubSupabaseState>);
});

afterEach(() => vi.useRealTimers());

describe("POST /team-polls : créer et envoyer", () => {
  it("coach de l'équipe : 200, sondage d'équipe envoyé, destinataires = joueurs hors coach-joueur", async () => {
    const res = await create(COACH15);
    expect(res.status).toBe(200);
    const poll = await json<PollDto>(res);
    expect(poll).toMatchObject({ scope: "team", status: "sent", open: true, targeted: 2, reachable: 2, audience: { type: "teams", teamIds: [U15F] }, teams: [{ id: U15F, name: "U15 (F)" }] });
    const row = state.clubPolls[0]!;
    expect(row).toMatchObject({ scope: "team", audience_type: "teams", audience_team_ids: [U15F], created_by: null, created_by_licencie_id: COACH15 });
    expect(state.clubPollRecipients.map((r) => r.licencie_id).sort()).toEqual([P1, P2]);
    expect(state.clubPollRecipients.every((r) => r.reachable && r.team_id === U15F && r.category === "U15")).toBe(true);
  });

  it("notification POLL_NEW : texte d'équipe, joignables seulement, jamais la question", async () => {
    await create(COACH15, { question: "QUESTION-SENTINELLE" });
    expect(notifications()).toHaveLength(1);
    expect(notifications()[0]).toMatchObject({ kind: "POLL_NEW", title: "Sondage de l'équipe", body: "Ton coach te pose une question, réponds dans l'app." });
    expect(notifications()[0]!.licencieIds.sort()).toEqual([P1, P2]);
    expect(JSON.stringify(notifyMock.mock.calls)).not.toContain("QUESTION-SENTINELLE");
  });

  it("avec un compte : created_by = le compte ; sans compte (lien personnel) : null", async () => {
    const res = await call("", { ...input(COACH15), tokens: [`as:${COACH15}`] }, asUser("coachacct"));
    expect(res.status).toBe(200);
    expect(state.clubPolls[0]).toMatchObject({ created_by: "coachacct", created_by_licencie_id: COACH15 });
  });

  it("coach d'une autre équipe : 403 NOT_TEAM_COACH, rien d'écrit", async () => {
    const res = await create(COACH13);
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toBe("NOT_TEAM_COACH");
    expect(state.clubPolls).toEqual([]);
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("joueur sans rôle : 403", async () => {
    const res = await create(P1);
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toBe("NOT_TEAM_COACH");
  });

  it("lien de compte `request` vers un coach : aucun droit, 403 NOT_TEAM_COACH", async () => {
    const res = await call("", { ...input(COACH15), tokens: [`as:${COACH15}`] }, asUser("req"));
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toBe("NOT_TEAM_COACH");
    expect(state.clubPolls).toEqual([]);
  });

  it("admin public : 200 sur n'importe quelle équipe", async () => {
    const res = await create(ADMIN, { teamIds: [U13M] });
    expect(res.status).toBe(200);
    expect(state.clubPolls[0]).toMatchObject({ audience_team_ids: [U13M], created_by_licencie_id: ADMIN });
    expect(state.clubPollRecipients.map((r) => r.licencie_id)).toEqual([P3]);
  });

  it("deux équipes dont une non gérée : 403, rien d'écrit", async () => {
    const res = await create(COACH15, { teamIds: [U15F, U13M] });
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toBe("NOT_TEAM_COACH");
    expect(state.clubPolls).toEqual([]);
  });

  it("deux équipes gérées : union des joueurs, fiche signataire = le coach des deux équipes", async () => {
    const res = await call("", { ...input(COACH15), tokens: [tokenOf(COACH15), tokenOf(COACH_BOTH)], teamIds: [U15F, U13M] });
    expect(res.status).toBe(200);
    expect(state.clubPolls[0]).toMatchObject({ audience_team_ids: [U15F, U13M], created_by_licencie_id: COACH_BOTH });
    expect(state.clubPollRecipients.map((r) => r.licencie_id).sort()).toEqual([P1, P2, P3]);
  });

  it("6e sondage ouvert sur une équipe : 409 TOO_MANY_OPEN_TEAM_POLLS ; clos ou échu ne comptent pas ; une autre équipe n'est pas touchée", async () => {
    for (let i = 0; i < 5; i += 1) expect((await create(COACH15)).status).toBe(200);
    const sixth = await create(COACH15);
    expect(sixth.status).toBe(409);
    expect(await errorOf(sixth)).toBe("TOO_MANY_OPEN_TEAM_POLLS");
    expect(state.clubPolls).toHaveLength(5);

    expect((await create(COACH_BOTH, { teamIds: [U13M] })).status).toBe(200);
    state.clubPolls[0]!.status = "closed";
    expect((await create(COACH15)).status).toBe(200);
    state.clubPolls[1]!.closes_at = inDays(-1);
    state.clubPolls[2]!.closes_at = inDays(-1);
    expect((await create(COACH15)).status).toBe(200);
  });

  it("aucun joignable : 409 POLL_EMPTY_AUDIENCE, aucun sondage laissé derrière", async () => {
    const res = await create(ADMIN, { teamIds: [U11M] });
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toBe("POLL_EMPTY_AUDIENCE");
    expect(state.clubPolls).toEqual([]);
    expect(state.clubPollOptions).toEqual([]);
  });

  it("mêmes validations que l'admin : date passée, choix, équipe inconnue", async () => {
    const past = await create(COACH15, { closesAt: inDays(-1) });
    expect([past.status, await errorOf(past)]).toEqual([400, "CLOSES_AT_PAST"]);
    const options = await create(COACH15, { options: ["Seul"] });
    expect([options.status, await errorOf(options)]).toEqual([400, "POLL_OPTIONS_INVALID"]);
    const text = await create(COACH15, { answerType: "text", options: ["Non"] });
    expect([text.status, await errorOf(text)]).toEqual([400, "POLL_OPTIONS_INVALID"]);
    const unknown = await create(ADMIN, { teamIds: ["11111111-1111-4111-8111-0000000000ff"] });
    expect([unknown.status, await errorOf(unknown)]).toEqual([400, "UNKNOWN_TEAM"]);
    expect((await create(COACH15, { question: "" })).status).toBe(400);
    expect((await call("", { ...input(COACH15), audience: { type: "all" } })).status).toBe(400);
    expect(state.clubPolls).toEqual([]);
  });

  it("aucune personne valide (lien inconnu) : 403, jamais un accès", async () => {
    const res = await call("", { ...input(COACH15), tokens: ["lien-inconnu-0123456789"] });
    expect(res.status).toBe(403);
    expect(state.clubPolls).toEqual([]);
  });
});
