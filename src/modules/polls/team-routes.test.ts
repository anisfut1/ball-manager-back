import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";
import { resetRateLimits } from "../../security/rate-limit.js";
import type { PollDto } from "../../contracts/polls.js";

/** Sondages d'équipe côté coach (espace public). Données fictives. */
let state: FakeClubSupabaseState;
const users: Record<string, string> = { coachacct: "coachacct@example.test", req: "req@example.test", p1acct: "p1acct@example.test", webadmin: "webadmin@example.test", holder: "holder@example.test" };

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
const COACH_PLAYER = "66666666-6666-4666-8666-0000000000c6"; // joue ET coache l'U15F : destinataire (lot 8a)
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
const input = (who: string, extra: Record<string, unknown> = {}) => ({ tokens: [tokenOf(who)], teamIds: [U15F], title: "Tournoi de Noël", question: "Qui vient au tournoi ?", answerType: "single", options: ["Oui", "Non"], closesAt: inDays(5), ...extra });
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
  // Admin web : compte club_admin sans fiche rattachée (son prénom vient du nom d'affichage).
  state.memberships.push({ id: "m-web", club_id: CLUB_A.id, user_id: "webadmin", status: "active" });
  state.roles.push({ membership_id: "m-web", role: "club_admin", scope_team_id: null });
  state.profiles.push({ user_id: "webadmin", display_name: "Wanda Admin" });
});

afterEach(() => vi.useRealTimers());

describe("POST /team-polls : créer et envoyer", () => {
  it("coach de l'équipe : 200, sondage d'équipe envoyé, destinataires = joueurs ET coachs (créateur compris)", async () => {
    const res = await create(COACH15);
    expect(res.status).toBe(200);
    const poll = await json<PollDto>(res);
    expect(poll).toMatchObject({ scope: "team", status: "sent", open: true, targeted: 5, reachable: 5, audience: { type: "teams", teamIds: [U15F] }, teams: [{ id: U15F, name: "U15 (F)" }] });
    const row = state.clubPolls[0]!;
    expect(row).toMatchObject({ scope: "team", audience_type: "teams", audience_team_ids: [U15F], created_by: null, created_by_licencie_id: COACH15 });
    expect(state.clubPollRecipients.map((r) => r.licencie_id).sort()).toEqual([P1, P2, COACH15, COACH_PLAYER, COACH_BOTH].sort());
    expect(state.clubPollRecipients.every((r) => r.reachable)).toBe(true);
    // Chacun garde SA fiche : un coach sans équipe principale (COACH15, COACH_BOTH) n'a ni équipe ni catégorie figées.
    const frozen = (id: string) => state.clubPollRecipients.find((r) => r.licencie_id === id);
    for (const id of [P1, P2, COACH_PLAYER]) expect(frozen(id)).toMatchObject({ team_id: U15F, category: "U15" });
    for (const id of [COACH15, COACH_BOTH]) expect(frozen(id)).toMatchObject({ team_id: null, category: null });
  });

  it("notification POLL_NEW : texte d'équipe, joignables seulement, jamais la question", async () => {
    await create(COACH15, { question: "QUESTION-SENTINELLE" });
    expect(notifications()).toHaveLength(1);
    expect(notifications()[0]).toMatchObject({ kind: "POLL_NEW", title: "Sondage de l'équipe", body: "Ton coach te pose une question, réponds dans l'app." });
    // Le créateur (COACH15) est destinataire mais jamais notifié.
    expect(notifications()[0]!.licencieIds.sort()).toEqual([P1, P2, COACH_PLAYER, COACH_BOTH].sort());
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
    expect(state.clubPollRecipients.map((r) => r.licencie_id).sort()).toEqual([P3, COACH13, COACH_BOTH].sort());
  });

  it("deux équipes dont une non gérée : 403, rien d'écrit", async () => {
    const res = await create(COACH15, { teamIds: [U15F, U13M] });
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toBe("NOT_TEAM_COACH");
    expect(state.clubPolls).toEqual([]);
  });

  it("deux équipes gérées : union des licenciés (coachs compris, sans doublon), fiche signataire = le coach des deux équipes", async () => {
    const res = await call("", { ...input(COACH15), tokens: [tokenOf(COACH15), tokenOf(COACH_BOTH)], teamIds: [U15F, U13M] });
    expect(res.status).toBe(200);
    expect(state.clubPolls[0]).toMatchObject({ audience_team_ids: [U15F, U13M], created_by_licencie_id: COACH_BOTH });
    expect(state.clubPollRecipients.map((r) => r.licencie_id).sort()).toEqual([P1, P2, P3, COACH15, COACH13, COACH_BOTH, COACH_PLAYER].sort());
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

  it("la notification échoue après l'envoi : le sondage envoyé et ses destinataires figés restent", async () => {
    notifyMock.mockRejectedValueOnce(new Error("APNs indisponible"));
    const res = await create(COACH15);
    expect(res.status).toBe(500);
    expect(state.clubPolls).toEqual([expect.objectContaining({ status: "sent", targeted_count: 5 })]);
    expect(state.clubPollRecipients).toHaveLength(5);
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

// ─── Lecture, résultats, destinataires, clôture ──────────────────────────────

const SENTINELS = ["fuite@example.test", "0600000000", "LIC-SENTINELLE"];
const FOREIGN_ID = "99999999-9999-4999-8999-0000000000ff";

/** Ligne brute (autre portée, autre club, brouillon) : ce que l'API coach ne sait pas créer. */
function seedRow(extra: Record<string, unknown> = {}): string {
  const id = `99999999-9999-4999-8999-${String(state.clubPolls.length + 100).padStart(12, "0")}`;
  state.clubPolls.push({
    id, club_id: CLUB_A.id, scope: "team", question: "Autre question ?", details: null, answer_type: "single", audience_type: "teams", audience_categories: [], audience_no_category: false, audience_team_ids: [U15F],
    status: "sent", results_visibility: "staff", auto_remind: true, closes_at: inDays(5), sent_at: inDays(-1), closed_at: null, created_at: inDays(-1), updated_at: inDays(-1), targeted_count: 1, reachable_count: 1, ...extra,
  });
  state.clubPollRecipients.push({ poll_id: id, club_id: extra.club_id ?? CLUB_A.id, licencie_id: P1, category: "U15", team_id: U15F, reachable: true });
  return id;
}
const pollIdOf = async (res: Response) => (await json<PollDto>(res)).id;
const respond = (pollId: string, licencieId: string, optionIds: string[]) => state.clubPollResponses.push({ poll_id: pollId, club_id: CLUB_A.id, licencie_id: licencieId, option_ids: optionIds, text_answer: null, answered_by_user_id: null, answered_via: "device", answered_at: inDays(0), updated_at: inDays(0) });

describe("POST /team-polls/list", () => {
  it("ne montre que les sondages dont l'appelant gère toutes les équipes", async () => {
    const mine = await pollIdOf(await create(COACH15));
    const other = await pollIdOf(await create(COACH13, { teamIds: [U13M] }));
    const both = await pollIdOf(await call("", { ...input(COACH_BOTH), teamIds: [U15F, U13M] }));
    seedRow({ scope: "club", audience_type: "all", audience_team_ids: [] });
    seedRow({ club_id: CLUB_B.id });
    seedRow({ status: "draft" });

    const ids = async (who: string) => (await json<{ polls: { id: string }[] }>(await call("/list", { tokens: [tokenOf(who)] }))).polls.map((p) => p.id).sort();
    expect(await ids(COACH15)).toEqual([mine]);
    expect(await ids(COACH13)).toEqual([other]);
    expect(await ids(COACH_BOTH)).toEqual([mine, other, both].sort());
    expect(await ids(P1)).toEqual([]);
    expect((await json<{ polls: { id: string }[] }>(await call("/list", { tokens: [tokenOf(ADMIN)] }))).polls.map((p) => p.id)).toEqual(expect.arrayContaining([mine, other, both]));
  });

  it("effectifs, équipes, ouverts d'abord puis clos des 30 derniers jours", async () => {
    const later = await pollIdOf(await create(COACH15, { closesAt: inDays(9) }));
    const sooner = await pollIdOf(await create(COACH15, { closesAt: inDays(2) }));
    const closedRecent = await pollIdOf(await create(COACH15));
    const closedOld = await pollIdOf(await create(COACH15));
    state.clubPolls.find((p) => p.id === closedRecent)!.status = "closed";
    state.clubPolls.find((p) => p.id === closedRecent)!.closed_at = inDays(-3);
    state.clubPolls.find((p) => p.id === closedOld)!.closes_at = inDays(-40);
    respond(sooner, P1, [state.clubPollOptions.find((o) => o.poll_id === sooner)!.id as string]);

    const { polls } = await json<{ polls: Record<string, unknown>[] }>(await call("/list", { tokens: [tokenOf(COACH15)] }));
    expect(polls.map((p) => p.id)).toEqual([sooner, later, closedRecent]);
    expect(polls[0]).toMatchObject({ status: "sent", open: true, targeted: 5, reachable: 5, answered: 1, noResponse: 4, teams: [{ id: U15F, name: "U15 (F)" }], closesAt: inDays(2) });
    expect(polls[2]).toMatchObject({ status: "closed", open: false });
  });

  it("sentinelles : jamais d'e-mail, de téléphone ni de numéro de licence", async () => {
    await create(COACH15);
    const text = await (await call("/list", { tokens: [tokenOf(COACH15)] })).text();
    for (const s of SENTINELS) expect(text).not.toContain(s);
  });
});

describe("POST /team-polls/:pollId/results, /recipients, /close", () => {
  it("résultats et destinataires pour le coach de l'équipe ; sans coordonnées", async () => {
    const id = await pollIdOf(await create(COACH15));
    const yes = state.clubPollOptions.find((o) => o.poll_id === id && o.label === "Oui")!.id as string;
    respond(id, P1, [yes]);

    const results = await call(`/${id}/results`, { tokens: [tokenOf(COACH15)] });
    expect(results.status).toBe(200);
    const body = await json<{ totals: Record<string, number>; options: { label: string; count: number }[]; byCategory: { category: string }[] }>(results);
    expect(body.totals).toMatchObject({ targeted: 5, reachable: 5, answered: 1, noResponse: 4 });
    expect(body.options).toEqual([expect.objectContaining({ label: "Oui", count: 1 }), expect.objectContaining({ label: "Non", count: 0 })]);
    expect(body.byCategory.map((c) => c.category)).toEqual(["U15", null]);

    const pending = await call(`/${id}/recipients`, { tokens: [tokenOf(COACH15)], status: "no_response" });
    expect(pending.status).toBe(200);
    const list = await json<{ recipients: { licencieId: string; firstName: string }[]; total: number; nextCursor: string | null }>(pending);
    expect(list).toMatchObject({ total: 4, nextCursor: null });
    expect(list.recipients.map((r) => r.licencieId).sort()).toEqual([P2, COACH15, COACH_PLAYER, COACH_BOTH].sort());

    const answered = await call(`/${id}/recipients`, { tokens: [tokenOf(COACH15)], status: "answered", q: "joueur1" });
    expect((await json<{ total: number }>(answered)).total).toBe(1);
    expect((await call(`/${id}/recipients`, { tokens: [tokenOf(COACH15)], status: "nimporte" })).status).toBe(400);
    expect((await call(`/${id}/results`, { tokens: [tokenOf(COACH15)], categories: ["Inconnue"] })).status).toBe(400);

    for (const path of [`/${id}/results`, `/${id}/recipients`]) {
      const text = await (await call(path, { tokens: [tokenOf(COACH15)] })).text();
      for (const s of SENTINELS) expect(text).not.toContain(s);
    }
  });

  it("404 identique : autre équipe, sondage du club, autre club, brouillon, équipes partiellement gérées, inconnu, identifiant invalide", async () => {
    const otherTeam = await pollIdOf(await create(COACH13, { teamIds: [U13M] }));
    const twoTeams = await pollIdOf(await call("", { ...input(COACH_BOTH), teamIds: [U15F, U13M] }));
    const club = seedRow({ scope: "club", audience_type: "all", audience_team_ids: [] });
    const foreignClub = seedRow({ club_id: CLUB_B.id });
    const draft = seedRow({ status: "draft" });
    const noTeam = seedRow({ audience_team_ids: [] });

    const seen = new Set<string>();
    for (const id of [otherTeam, twoTeams, club, foreignClub, draft, noTeam, FOREIGN_ID, "pas-un-uuid"]) {
      for (const [path, extra] of [["results", {}], ["recipients", {}], ["close", {}], ["remind", {}]] as const) {
        const res = await call(`/${id}/${path}`, { tokens: [tokenOf(COACH15)], ...extra });
        expect([id, path, res.status]).toEqual([id, path, 404]);
        const body = await res.json();
        expect((body as { error: { code: string } }).error.code).toBe("POLL_NOT_FOUND");
        seen.add(JSON.stringify(body));
      }
    }
    expect(seen.size).toBe(1);
  });

  it("joueur, lien `request` ou lien inconnu : 404 sur un sondage qui existe", async () => {
    const id = await pollIdOf(await create(COACH15));
    expect((await call(`/${id}/results`, { tokens: [tokenOf(P1)] })).status).toBe(404);
    expect((await call(`/${id}/results`, { tokens: [`as:${COACH15}`] }, asUser("req"))).status).toBe(404);
    expect((await call(`/${id}/results`, { tokens: ["lien-inconnu-0123456789"] })).status).toBe(404);
  });

  it("un admin lit et clôture n'importe quel sondage d'équipe", async () => {
    const id = await pollIdOf(await create(COACH13, { teamIds: [U13M] }));
    expect((await call(`/${id}/results`, { tokens: [tokenOf(ADMIN)] })).status).toBe(200);
    expect((await call(`/${id}/close`, { tokens: [tokenOf(ADMIN)] })).status).toBe(200);
  });

  it("clôture : le coach clôt, deuxième clôture 409, un autre coach 404", async () => {
    const id = await pollIdOf(await create(COACH15));
    expect((await call(`/${id}/close`, { tokens: [tokenOf(COACH13)] })).status).toBe(404);
    const closed = await call(`/${id}/close`, { tokens: [tokenOf(COACH15)] });
    expect(closed.status).toBe(200);
    expect(await json<PollDto>(closed)).toMatchObject({ status: "closed", open: false, teams: [{ id: U15F }] });
    const again = await call(`/${id}/close`, { tokens: [tokenOf(COACH15)] });
    expect([again.status, await errorOf(again)]).toEqual([409, "POLL_ALREADY_CLOSED"]);
    const { polls } = await json<{ polls: { id: string; status: string }[] }>(await call("/list", { tokens: [tokenOf(COACH15)] }));
    expect(polls).toEqual([expect.objectContaining({ id, status: "closed", open: false })]);
  });
});

describe("côté joueur : accueil et réponse", () => {
  it("un destinataire voit CLUB_POLL (scope team, teamName) et répond par la route du lot 2 ; le coach le voit", async () => {
    const id = await pollIdOf(await create(COACH15));
    const home = await app.request("/v1/public/clubs/club-a/team-life/action-center", { method: "POST", headers: { "content-type": "application/json", ...asUser("p1acct") }, body: JSON.stringify({ tokens: [`as:${P1}`] }) });
    expect(home.status).toBe(200);
    const actions = (await json<{ actions: { type: string; poll?: { id: string; scope: string; teamName: string | null }; people?: unknown[] }[] }>(home)).actions.filter((a) => a.type === "CLUB_POLL");
    expect(actions).toHaveLength(1);
    expect(actions[0]!.poll).toMatchObject({ id, scope: "team", teamName: "U15 (F)" });

    const optionId = state.clubPollOptions.find((o) => o.poll_id === id && o.label === "Oui")!.id;
    const answer = await app.request(`/v1/public/clubs/club-a/polls/${id}/respond`, { method: "POST", headers: { "content-type": "application/json", ...asUser("p1acct") }, body: JSON.stringify({ tokens: [`as:${P1}`], licencieId: P1, optionIds: [optionId] }) });
    expect(answer.status).toBe(200);
    const results = await json<{ totals: { answered: number; noResponse: number } }>(await call(`/${id}/results`, { tokens: [tokenOf(COACH15)] }));
    expect(results.totals).toMatchObject({ answered: 1, noResponse: 4 });
  });

  it("le coach-joueur est destinataire : le sondage apparaît à son accueil", async () => {
    await create(COACH15);
    const home = await app.request("/v1/public/clubs/club-a/team-life/action-center", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tokens: [tokenOf(COACH_PLAYER)] }) });
    expect((await json<{ actions: { type: string; open: boolean }[] }>(home)).actions.filter((a) => a.type === "CLUB_POLL")).toEqual([expect.objectContaining({ open: true })]);
  });
});

// ─── Relance ─────────────────────────────────────────────────────────────────

type RemindBody = { reminded: number; reminders: { used: number; max: number; nextAllowedAt: string | null; history: { automatic: boolean; count: number; message: string | null; by: { kind: string; firstName: string | null } | null }[] } };
const adminRemind = (pollId: string) => app.request(`/v1/clubs/${CLUB_A.id}/polls/${pollId}/remind`, { method: "POST", headers: { "content-type": "application/json", ...asUser("webadmin") }, body: "{}" });
const hours = (n: number) => vi.setSystemTime(new Date(NOW.getTime() + n * 3_600_000));
const reminders = () => notifications().filter((n) => n.kind === "POLL_REMINDER");

describe("POST /team-polls/:pollId/remind", () => {
  it("relance les joignables sans réponse : fiche du coach, prénom du coach, texte d'équipe, message jamais notifié", async () => {
    const id = await pollIdOf(await create(COACH15, { question: "QUESTION-SENTINELLE" }));
    respond(id, P1, [state.clubPollOptions.find((o) => o.poll_id === id)!.id as string]);
    hours(1);
    const res = await call(`/${id}/remind`, { tokens: [tokenOf(COACH15)], message: "MESSAGE-SENTINELLE" });
    expect(res.status).toBe(200);
    const body = await json<RemindBody>(res);
    expect(body.reminded).toBe(3);
    expect(body.reminders).toMatchObject({ used: 1, max: 3 });
    expect(body.reminders.history[0]).toMatchObject({ automatic: false, count: 3, message: "MESSAGE-SENTINELLE", by: { kind: "licencie", firstName: "Coach-c5" } });

    expect(state.responseReminders[0]).toMatchObject({ subject_type: "club_poll", subject_id: id, sent_by_licencie_id: COACH15, sent_by_user_id: null });
    expect((state.responseReminders[0]!.licencie_ids as string[]).sort()).toEqual([P2, COACH_PLAYER, COACH_BOTH].sort());
    expect(reminders()).toHaveLength(1);
    expect(reminders()[0]).toMatchObject({ title: "Réponse attendue", body: "Ton coach attend ta réponse à un sondage." });
    expect(reminders()[0]!.licencieIds.sort()).toEqual([P2, COACH_PLAYER, COACH_BOTH].sort());
    expect(JSON.stringify(notifyMock.mock.calls)).not.toMatch(/MESSAGE-SENTINELLE|QUESTION-SENTINELLE/);
  });

  it("avec un compte : sent_by_user_id renseigné en plus de la fiche", async () => {
    const id = await pollIdOf(await create(COACH15));
    const res = await call(`/${id}/remind`, { tokens: [`as:${COACH15}`] }, asUser("coachacct"));
    expect(res.status).toBe(200);
    expect(state.responseReminders[0]).toMatchObject({ sent_by_user_id: "coachacct", sent_by_licencie_id: COACH15 });
  });

  it("12 h et 3 au plus, partagés avec l'admin du web sur le même sondage", async () => {
    const id = await pollIdOf(await create(COACH15));
    expect((await call(`/${id}/remind`, { tokens: [tokenOf(COACH15)] })).status).toBe(200);

    hours(1);
    const soon = await adminRemind(id);
    expect([soon.status, await errorOf(soon)]).toEqual([409, "REMIND_TOO_SOON"]);
    const soonCoach = await call(`/${id}/remind`, { tokens: [tokenOf(COACH15)] });
    expect([soonCoach.status, await errorOf(soonCoach)]).toEqual([409, "REMIND_TOO_SOON"]);

    hours(13);
    expect((await adminRemind(id)).status).toBe(200);
    hours(26);
    const third = await call(`/${id}/remind`, { tokens: [tokenOf(ADMIN)] });
    expect(third.status).toBe(200);
    const status = (await json<RemindBody>(third)).reminders;
    expect(status).toMatchObject({ used: 3, max: 3 });
    // L'admin web n'a pas de fiche : son prénom vient de son nom d'affichage (premier mot).
    expect(status.history.map((h) => h.by?.firstName)).toEqual(["Admin", "Wanda", "Coach-c5"]);

    hours(40);
    const fourth = await call(`/${id}/remind`, { tokens: [tokenOf(COACH15)] });
    expect([fourth.status, await errorOf(fourth)]).toEqual([409, "REMIND_LIMIT_REACHED"]);
    expect((await adminRemind(id)).status).toBe(409);
  });

  it("tous ont répondu : 409 NOTHING_TO_REMIND ; sondage clos : 409 POLL_CLOSED", async () => {
    const id = await pollIdOf(await create(COACH15));
    const option = state.clubPollOptions.find((o) => o.poll_id === id)!.id as string;
    // Le créateur (COACH15) n'a pas répondu mais n'est jamais relancé : rien à relancer.
    for (const who of [P1, P2, COACH_PLAYER, COACH_BOTH]) respond(id, who, [option]);
    const none = await call(`/${id}/remind`, { tokens: [tokenOf(COACH15)] });
    expect([none.status, await errorOf(none)]).toEqual([409, "NOTHING_TO_REMIND"]);
    await call(`/${id}/close`, { tokens: [tokenOf(COACH15)] });
    const closed = await call(`/${id}/remind`, { tokens: [tokenOf(COACH15)] });
    expect([closed.status, await errorOf(closed)]).toEqual([409, "POLL_CLOSED"]);
  });

  it("filtre : licencieIds restreint la relance ; message trop long refusé", async () => {
    const id = await pollIdOf(await create(COACH15));
    expect((await call(`/${id}/remind`, { tokens: [tokenOf(COACH15)], message: "x".repeat(301) })).status).toBe(400);
    const res = await call(`/${id}/remind`, { tokens: [tokenOf(COACH15)], licencieIds: [P1] });
    expect((await json<RemindBody>(res)).reminded).toBe(1);
    expect(reminders()[0]!.licencieIds).toEqual([P1]);
  });
});

// ─── Lot 8a : créateur et non-destinataires ──────────────────────────────────

describe("le créateur d'un sondage d'équipe", () => {
  const publicPost = (path: string, body: unknown) => app.request(`/v1/public/clubs/club-a${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const optionOf = (pollId: string) => state.clubPollOptions.find((o) => o.poll_id === pollId && o.label === "Oui")!.id as string;

  it("est destinataire, peut répondre, et sa réponse est comptée", async () => {
    const id = await pollIdOf(await create(COACH15, { question: "QUESTION-SENTINELLE" }));
    expect(state.clubPollRecipients.some((r) => r.poll_id === id && r.licencie_id === COACH15 && r.reachable)).toBe(true);

    const answer = await publicPost(`/polls/${id}/respond`, { tokens: [tokenOf(COACH15)], licencieId: COACH15, optionIds: [optionOf(id)] });
    expect(answer.status).toBe(200);
    const results = await json<{ totals: Record<string, number> }>(await call(`/${id}/results`, { tokens: [tokenOf(COACH15)] }));
    expect(results.totals).toMatchObject({ targeted: 5, reachable: 5, answered: 1, noResponse: 4 });
    expect(JSON.stringify(notifyMock.mock.calls)).not.toContain("QUESTION-SENTINELLE");
  });

  it("n'est ni notifié à l'envoi ni relancé (manuel, par un autre coach ou l'admin web) ; `reminded` et `count` ne comptent que les notifiés", async () => {
    const id = await pollIdOf(await create(COACH15));
    expect(notifications().filter((n) => n.kind === "POLL_NEW").flatMap((n) => n.licencieIds)).not.toContain(COACH15);

    hours(1);
    // COACH_BOTH relance : le créateur (COACH15) est exclu, COACH_BOTH lui-même n'est pas le créateur donc relancé.
    const res = await call(`/${id}/remind`, { tokens: [tokenOf(COACH_BOTH)] });
    const body = await json<RemindBody>(res);
    expect(body.reminded).toBe(4);
    expect(body.reminders.history[0]).toMatchObject({ count: 4 });
    expect(reminders()[0]!.licencieIds).not.toContain(COACH15);

    hours(14);
    expect((await json<RemindBody>(await adminRemind(id))).reminded).toBe(4);
    expect(reminders().flatMap((n) => n.licencieIds)).not.toContain(COACH15);
  });
});

describe("sentinelle : un non-destinataire ne voit ni ne répond", () => {
  it("coach de l'équipe d'un sondage envoyé avant ce lot (jamais destinataire) : 404 POLL_NOT_FOUND au détail et à la réponse", async () => {
    const id = seedRow(); // destinataire figé : P1 seulement
    const optionId = "88888888-8888-4888-8888-000000000001";
    state.clubPollOptions.push({ id: optionId, poll_id: id, club_id: CLUB_A.id, position: 0, label: "Oui" });
    const post = (path: string, body: unknown) => app.request(`/v1/public/clubs/club-a${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    for (const who of [COACH15, COACH_PLAYER]) {
      const detail = await post(`/polls/${id}`, { tokens: [tokenOf(who)] });
      expect([who, detail.status, await errorOf(detail)]).toEqual([who, 404, "POLL_NOT_FOUND"]);
      const answer = await post(`/polls/${id}/respond`, { tokens: [tokenOf(who)], licencieId: who, optionIds: [optionId] });
      expect([who, answer.status, await errorOf(answer)]).toEqual([who, 404, "POLL_NOT_FOUND"]);
    }
    expect(state.clubPollResponses).toEqual([]);
  });
});

// ─── Admin web : filtre `scope` ──────────────────────────────────────────────

describe("GET /v1/clubs/:clubId/polls?scope=", () => {
  const list = (query = "", user = "webadmin") => app.request(`/v1/clubs/${CLUB_A.id}/polls${query}`, { headers: asUser(user) });

  it("sans paramètre : sondages du club seulement, comme avant ; scope=team : sondages d'équipe avec le nom des équipes", async () => {
    const team = await pollIdOf(await call("", { ...input(COACH_BOTH), teamIds: [U15F, U13M] }));
    const club = seedRow({ scope: "club", audience_type: "all", audience_team_ids: [], status: "sent" });

    const byDefault = await json<{ polls: { id: string; scope: string; teams?: unknown }[] }>(await list());
    expect(byDefault.polls.map((p) => p.id)).toEqual([club]);
    expect(byDefault.polls[0]!.teams).toBeUndefined();
    expect((await json<{ polls: { id: string }[] }>(await list("?scope=club"))).polls.map((p) => p.id)).toEqual([club]);

    const teams = await json<{ polls: { id: string; scope: string; teams: { id: string; name: string }[] }[] }>(await list("?scope=team"));
    expect(teams.polls.map((p) => [p.id, p.scope])).toEqual([[team, "team"]]);
    expect(teams.polls[0]!.teams).toEqual([{ id: U15F, name: "U15 (F)" }, { id: U13M, name: "U13 (M)" }]);
  });

  it("valeur inconnue : 400 INVALID_SCOPE", async () => {
    const res = await list("?scope=tout");
    expect([res.status, await errorOf(res)]).toEqual([400, "INVALID_SCOPE"]);
  });
});

// ─── Lien des notifications ──────────────────────────────────────────────────

describe("lien des notifications : espace licencié", () => {
  const pathsOf = () => notifyMock.mock.calls.map((c) => (c[1] as { kind: string; path: (slug: string) => string }));

  it("envoi et relance d'un sondage d'équipe : /public/<slug>/sondages/<id>", async () => {
    const id = await pollIdOf(await create(COACH15));
    hours(1);
    expect((await call(`/${id}/remind`, { tokens: [tokenOf(COACH15)] })).status).toBe(200);
    const links = pathsOf().filter((n) => n.kind === "POLL_NEW" || n.kind === "POLL_REMINDER");
    expect(links.map((n) => n.kind)).toEqual(["POLL_NEW", "POLL_REMINDER"]);
    for (const n of links) expect(n.path("club-a")).toBe(`/public/club-a/sondages/${id}`);
  });
});

describe("titre du sondage d'équipe", () => {
  it("sans titre, vide ou de 81 caractères : 400, rien d'écrit ; les espaces sont retirés", async () => {
    const { title: _title, ...withoutTitle } = input(COACH15);
    const missing = await call("", withoutTitle);
    expect(missing.status).toBe(400);
    expect(JSON.stringify(await missing.json())).toContain("Donne un titre au sondage.");
    expect((await create(COACH15, { title: "   " })).status).toBe(400);
    const long = await create(COACH15, { title: "x".repeat(81) });
    expect(long.status).toBe(400);
    expect(JSON.stringify(await long.json())).toContain("Le titre fait 80 caractères au plus.");
    expect(state.clubPolls).toHaveLength(0);
    const ok = await create(COACH15, { title: "  Tournoi de Noël  " });
    expect(ok.status).toBe(200);
    expect((await json<PollDto>(ok)).title).toBe("Tournoi de Noël");
    expect(state.clubPolls[0]?.title).toBe("Tournoi de Noël");
  });

  it("le titre est dans le résumé de la liste ; un ancien sondage donne null", async () => {
    const id = await pollIdOf(await create(COACH15));
    const legacy = seedRow({});
    state.clubPolls.find((p) => p.id === legacy)!.title = null;
    const { polls } = await json<{ polls: { id: string; title: string | null }[] }>(await call("/list", { tokens: [tokenOf(COACH15)] }));
    expect(Object.fromEntries(polls.map((p) => [p.id, p.title]))).toEqual({ [id]: "Tournoi de Noël", [legacy]: null });
  });

  it("le titre est dans les résultats", async () => {
    const id = await pollIdOf(await create(COACH15));
    const results = await json<{ title: string | null }>(await call(`/${id}/results`, { tokens: [tokenOf(COACH15)] }));
    expect(results.title).toBe("Tournoi de Noël");
  });
});

describe("POST /team-polls/:pollId/reopen", () => {
  const reopen = (who: string, id: string, extra: Record<string, unknown> = {}) => call(`/${id}/reopen`, { tokens: [tokenOf(who)], ...extra });
  const close = (who: string, id: string) => call(`/${id}/close`, { tokens: [tokenOf(who)] });
  const reopened = () => notifications().filter((n) => n.kind === "POLL_REOPENED");
  const row = (id: string) => state.clubPolls.find((p) => p.id === id)!;
  const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

  it("le coach rouvre son sondage clos : ouvert, date gardée, équipes renvoyées, réponses et destinataires intacts", async () => {
    const id = await pollIdOf(await create(COACH15));
    const yes = state.clubPollOptions.find((o) => o.poll_id === id && o.label === "Oui")!.id as string;
    respond(id, P1, [yes]);
    await close(COACH15, id);
    const before = JSON.stringify({ recipients: state.clubPollRecipients, responses: state.clubPollResponses, counts: [row(id).targeted_count, row(id).reachable_count] });
    const res = await reopen(COACH15, id);
    expect(res.status).toBe(200);
    expect(await json<PollDto>(res)).toMatchObject({ id, status: "sent", open: true, closedAt: null, closesAt: inDays(5), scope: "team", teams: [{ id: U15F, name: "U15 (F)" }] });
    expect(JSON.stringify({ recipients: state.clubPollRecipients, responses: state.clubPollResponses, counts: [row(id).targeted_count, row(id).reachable_count] })).toBe(before);
  });

  it("notification POLL_REOPENED : texte d'équipe, joignables sans réponse, sans le créateur ni les répondants, sans relance enregistrée", async () => {
    const id = await pollIdOf(await create(COACH15, { title: "TITRE-SENTINELLE", question: "QUESTION-SENTINELLE" }));
    const yes = state.clubPollOptions.find((o) => o.poll_id === id && o.label === "Oui")!.id as string;
    respond(id, P1, [yes]);
    await close(COACH15, id);
    notifyMock.mockClear();
    await reopen(COACH15, id);
    expect(reopened()).toHaveLength(1);
    expect(reopened()[0]).toMatchObject({ title: "Sondage rouvert", body: "Ton coach a rouvert un sondage, réponds dans l'app." });
    // Destinataires : P1 (a répondu), P2, COACH15 (créateur), COACH_PLAYER, COACH_BOTH.
    expect(reopened()[0]!.licencieIds.sort()).toEqual([P2, COACH_PLAYER, COACH_BOTH].sort());
    expect(JSON.stringify(notifyMock.mock.calls)).not.toContain("SENTINELLE");
    expect(state.responseReminders).toHaveLength(0);
  });

  it("une deuxième réouverture notifie de nouveau, avec une autre dedupeKey", async () => {
    const id = await pollIdOf(await create(COACH15));
    await close(COACH15, id);
    await reopen(COACH15, id);
    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    await close(COACH15, id);
    await reopen(COACH15, id);
    const keys = notifyMock.mock.calls.map((c) => (c[1] as { kind: string; dedupeKey: string })).filter((n) => n.kind === "POLL_REOPENED").map((n) => n.dedupeKey);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
  });

  it("échu : closesAt obligatoire (400 POLL_CLOSES_AT_REQUIRED), puis ouvert avec une date future ; une date passée : 400", async () => {
    const id = await pollIdOf(await create(COACH15));
    vi.setSystemTime(new Date(NOW.getTime() + 6 * 86_400_000));
    const refused = await reopen(COACH15, id);
    expect([refused.status, await code(refused)]).toEqual([400, "POLL_CLOSES_AT_REQUIRED"]);
    expect((await reopen(COACH15, id, { closesAt: inDays(-1) })).status).toBe(400);
    const later = new Date(NOW.getTime() + 9 * 86_400_000).toISOString();
    const ok = await reopen(COACH15, id, { closesAt: later });
    expect(ok.status).toBe(200);
    expect(await json<PollDto>(ok)).toMatchObject({ open: true, closesAt: later });
  });

  it("déjà ouvert : 409 POLL_ALREADY_OPEN", async () => {
    const id = await pollIdOf(await create(COACH15));
    const res = await reopen(COACH15, id);
    expect([res.status, await code(res)]).toEqual([409, "POLL_ALREADY_OPEN"]);
    expect(notifications().filter((n) => n.kind === "POLL_REOPENED")).toHaveLength(0);
  });

  it("limite : une équipe qui a déjà 5 sondages ouverts ne peut pas en rouvrir un (409 TOO_MANY_OPEN_TEAM_POLLS)", async () => {
    const first = await pollIdOf(await create(COACH15));
    await close(COACH15, first);
    for (let n = 0; n < 5; n += 1) expect((await create(COACH15)).status).toBe(200);
    const res = await reopen(COACH15, first);
    expect([res.status, await code(res)]).toEqual([409, "TOO_MANY_OPEN_TEAM_POLLS"]);
    expect(row(first).status).toBe("closed");
    // Une place se libère : la réouverture passe.
    await close(COACH15, state.clubPolls.find((p) => p.status === "sent")!.id as string);
    expect((await reopen(COACH15, first)).status).toBe(200);
  });

  it("coach d'une autre équipe, sondage du club, brouillon, autre club, inconnu : 404 POLL_NOT_FOUND, rien ne change", async () => {
    const mine = await pollIdOf(await create(COACH15));
    await close(COACH15, mine);
    const club = seedRow({ scope: "club", audience_type: "all", audience_team_ids: [], status: "closed", closed_at: inDays(-1) });
    const draft = seedRow({ status: "draft" });
    const foreign = seedRow({ club_id: CLUB_B.id, status: "closed", closed_at: inDays(-1) });
    for (const id of [mine]) {
      const res = await reopen(COACH13, id);
      expect([res.status, await code(res)]).toEqual([404, "POLL_NOT_FOUND"]);
    }
    for (const id of [club, draft, foreign, "99999999-9999-4999-8999-999999999999", "pas-un-uuid"]) {
      const res = await reopen(COACH15, id);
      expect([id, res.status, await code(res)]).toEqual([id, 404, "POLL_NOT_FOUND"]);
    }
    expect(row(club).status).toBe("closed");
    expect(row(draft).status).toBe("draft");
    expect(row(mine).status).toBe("closed");
  });

  it("un joueur (sans droit) : 404 ; l'admin public rouvre n'importe quel sondage d'équipe", async () => {
    const id = await pollIdOf(await create(COACH15));
    await close(COACH15, id);
    expect((await reopen(P1, id)).status).toBe(404);
    expect((await reopen(ADMIN, id)).status).toBe(200);
  });

  it("sentinelle : deux réouvertures simultanées, une seule réussit", async () => {
    const id = await pollIdOf(await create(COACH15));
    await close(COACH15, id);
    notifyMock.mockClear();
    const results = await Promise.all([reopen(COACH15, id), reopen(COACH15, id)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(reopened()).toHaveLength(1);
  });
});

describe("réouverture d'un sondage d'équipe par l'admin web", () => {
  const adminReopen = (id: string, body: unknown = {}) => app.request(`/v1/clubs/${CLUB_A.id}/polls/${id}/reopen`, { method: "POST", headers: { "content-type": "application/json", ...asUser("webadmin") }, body: JSON.stringify(body) });

  it("rouvre un sondage d'équipe : texte du coach, créateur exclu, réponses intactes", async () => {
    const id = await pollIdOf(await create(COACH15));
    await call(`/${id}/close`, { tokens: [tokenOf(COACH15)] });
    notifyMock.mockClear();
    const res = await adminReopen(id);
    expect(res.status).toBe(200);
    expect(await json<PollDto>(res)).toMatchObject({ scope: "team", open: true });
    const note = notifications().find((n) => n.kind === "POLL_REOPENED")!;
    expect(note).toMatchObject({ title: "Sondage rouvert", body: "Ton coach a rouvert un sondage, réponds dans l'app." });
    expect(note.licencieIds).not.toContain(COACH15);
  });

  it("la limite de 5 sondages ouverts par équipe s'applique aussi à l'admin", async () => {
    const first = await pollIdOf(await create(COACH15));
    await call(`/${first}/close`, { tokens: [tokenOf(COACH15)] });
    for (let n = 0; n < 5; n += 1) expect((await create(COACH15)).status).toBe(200);
    const res = await adminReopen(first);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("TOO_MANY_OPEN_TEAM_POLLS");
  });
});
