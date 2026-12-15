import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { resetRateLimits } from "../../security/rate-limit.js";
import type { PollDto, PollRecipientListDto, PollRemindResultDto, PollResultsDto } from "../../contracts/polls.js";

/** Sondages du club, espace admin. Données fictives. */
let state: FakeClubSupabaseState;
const users: Record<string, string> = {
  admin: "admin@example.test",
  corr: "corr@example.test",
  joueur: "joueur@example.test",
  parent: "parent@example.test",
  coach: "coach@example.test",
  tables: "tables@example.test",
  adminb: "adminb@example.test",
};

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

const notifyMock = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../push/service.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../push/service.js")>()), notify: notifyMock }));

const { app } = await import("../../app.js");

const CLUB_A = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const CLUB_B = { ...CLUB_A, id: "bbbbbbbb-0000-0000-0000-000000000000", slug: "club-b", name: "Club B", ffbb_club_id: "B1" };

const T11 = "77777777-7777-4777-8777-000000000011";
const T15 = "77777777-7777-4777-8777-000000000015";
const TSE = "77777777-7777-4777-8777-000000000099";
const TB = "77777777-7777-4777-8777-0000000000bb";

const ANA = "66666666-6666-4666-8666-000000000001"; // U13 en équipe U15 → U15, compte lié
const BEN = "66666666-6666-4666-8666-000000000002"; // sans équipe ni catégorie, session d'appareil valide
const CLEO = "66666666-6666-4666-8666-000000000003"; // U11 (équipe), lien `request` seulement
const DAN = "66666666-6666-4666-8666-000000000004"; // U11 (libellé), lien personnel expiré
const EVA = "66666666-6666-4666-8666-000000000005"; // Seniors (équipe SE), compte lié sans jeton push
const FAY = "66666666-6666-4666-8666-000000000006"; // U9, aucun accès
const OLD = "66666666-6666-4666-8666-000000000007"; // inactive
const ZOE = "66666666-6666-4666-8666-0000000000bb"; // autre club
const LATE = "66666666-6666-4666-8666-000000000008"; // ajoutée après l'envoi

const SENTINELS = ["fuite@example.test", "0600000000", "LIC-SENTINELLE", "1990-01-01"];

function lic(id: string, firstName: string, lastName: string, extra: Partial<FakeLicencieRow> & Record<string, unknown> = {}): FakeLicencieRow {
  return { id, club_id: CLUB_A.id, first_name: firstName, last_name: lastName, license_number: "LIC-SENTINELLE", birth_date: "1990-01-01", email: "fuite@example.test", phone: "0600000000", photo_url: null, active: true, team_id: null, category_label: null, ...extra } as FakeLicencieRow;
}

const call = (path: string, init: { method?: string; body?: unknown; as?: string } = {}) =>
  app.request(path, {
    method: init.method ?? "GET",
    headers: { "content-type": "application/json", ...(init.as ? { authorization: `Bearer jwt-${init.as}` } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
const polls = (path = "", init: { method?: string; body?: unknown; as?: string } = {}) => call(`/v1/clubs/${CLUB_A.id}/polls${path}`, { as: "admin", ...init });
const json = async <T>(res: Response) => (await res.json()) as T;
const errorCode = async (res: Response) => (await res.json() as { error: { code: string } }).error.code;

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
const draftBody = (over: Record<string, unknown> = {}) => ({ title: "Repas du club", question: "Quel jour pour le repas du club ?", answerType: "single", options: ["Vendredi", "Samedi"], closesAt: inDays(7), audience: { type: "all" }, ...over });

async function createPoll(over: Record<string, unknown> = {}, as = "admin"): Promise<PollDto> {
  const res = await polls("", { method: "POST", body: draftBody(over), as });
  expect(res.status).toBe(201);
  return json<PollDto>(res);
}
async function sentPoll(over: Record<string, unknown> = {}): Promise<PollDto> {
  const poll = await createPoll(over);
  const res = await polls(`/${poll.id}/send`, { method: "POST" });
  expect(res.status).toBe(200);
  return json<PollDto>(res);
}
function answer(pollId: string, licencieId: string, fields: { option_ids?: string[]; text_answer?: string }) {
  state.clubPollResponses.push({ poll_id: pollId, club_id: CLUB_A.id, licencie_id: licencieId, option_ids: fields.option_ids ?? null, text_answer: fields.text_answer ?? null, answered_via: "account", answered_at: "2026-12-12T10:00:00.000Z" });
}

beforeEach(() => {
  resetRateLimits();
  notifyMock.mockClear();
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const link = (user: string, licencieId: string, source: string, status = "active") => ({ id: `${user}-${licencieId}`, club_id: CLUB_A.id, user_id: user, licencie_id: licencieId, status, source, created_at: "2026-01-01T00:00:00Z" });
  const member = (id: string, user: string, clubId = CLUB_A.id) => ({ id, club_id: clubId, user_id: user, status: "active" as const });
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB_A }, { ...CLUB_B }],
    teams: [
      { id: T11, club_id: CLUB_A.id, name: "U11 1", category: "U11", sexe: "M", numero_equipe: "1", active: true },
      { id: T15, club_id: CLUB_A.id, name: "U15 1", category: "U15", sexe: "F", numero_equipe: "1", active: true },
      { id: TSE, club_id: CLUB_A.id, name: "Seniors 1", category: "SE", sexe: "M", numero_equipe: "1", active: true },
      { id: TB, club_id: CLUB_B.id, name: "U13 B", category: "U13", sexe: null, numero_equipe: null, active: true },
    ],
    licencies: [
      lic(ANA, "Ana", "Martin", { team_id: T15, category_label: "U13" }),
      lic(BEN, "Ben", "Durand"),
      lic(CLEO, "Cléo", "Bernard", { team_id: T11 }),
      lic(DAN, "Dan", "Petit", { category_label: "U11" }),
      lic(EVA, "Eva", "Roux", { team_id: TSE }),
      lic(FAY, "Fay", "Moreau", { category_label: "U9" }),
      lic(OLD, "Old", "Ancien", { active: false, category_label: "U9" }),
      { ...lic(ZOE, "Zoé", "Autre", { team_id: TB }), club_id: CLUB_B.id } as FakeLicencieRow,
    ],
    memberships: [
      member("55555555-5555-4555-8555-000000000001", "admin"),
      member("55555555-5555-4555-8555-000000000002", "corr"),
      member("55555555-5555-4555-8555-000000000003", "joueur"),
      member("55555555-5555-4555-8555-000000000004", "parent"),
      member("55555555-5555-4555-8555-000000000005", "coach"),
      member("55555555-5555-4555-8555-000000000006", "tables"),
      member("55555555-5555-4555-8555-00000000000b", "adminb", CLUB_B.id),
    ],
    roles: [
      { membership_id: "55555555-5555-4555-8555-000000000001", role: "club_admin", scope_team_id: null },
      { membership_id: "55555555-5555-4555-8555-000000000002", role: "correspondant_club", scope_team_id: null },
      { membership_id: "55555555-5555-4555-8555-000000000003", role: "joueur", scope_team_id: null },
      { membership_id: "55555555-5555-4555-8555-000000000004", role: "parent", scope_team_id: null },
      { membership_id: "55555555-5555-4555-8555-000000000005", role: "coach", scope_team_id: null },
      { membership_id: "55555555-5555-4555-8555-000000000006", role: "responsable_tables", scope_team_id: null },
      { membership_id: "55555555-5555-4555-8555-00000000000b", role: "club_admin", scope_team_id: null },
    ],
    // Ana : compte lié, aucun jeton push enregistré. Cléo : lien sans preuve (`request`). Eva : compte lié.
    accountLinks: [link("u-ana", ANA, "personal_link"), link("u-cleo", CLEO, "request"), link("u-eva", EVA, "email_match"), link("u-fay", FAY, "invite", "pending")],
    publicTokens: [
      { id: "tok-ben", club_id: CLUB_A.id, licencie_id: BEN, token_hash: "h1", email: null, created_at: "2026-01-01T00:00:00Z", revoked_at: null, revoked_by: null, expires_at: future },
      { id: "tok-dan", club_id: CLUB_A.id, licencie_id: DAN, token_hash: "h2", email: null, created_at: "2026-01-01T00:00:00Z", revoked_at: null, revoked_by: null, expires_at: past },
    ],
    deviceSessions: [
      { id: "sess-ben", club_id: CLUB_A.id, expires_at: future, revoked_at: null },
      { id: "sess-dan", club_id: CLUB_A.id, expires_at: future, revoked_at: null },
    ],
    deviceSessionGrants: [
      { session_id: "sess-ben", club_id: CLUB_A.id, licencie_id: BEN, token_id: "tok-ben" },
      { session_id: "sess-dan", club_id: CLUB_A.id, licencie_id: DAN, token_id: "tok-dan" },
    ],
  } as Partial<FakeClubSupabaseState>);
});

const ALL_ROUTES: { method: string; path: (id: string) => string; body?: unknown }[] = [
  { method: "GET", path: () => "/categories" },
  { method: "GET", path: () => "" },
  { method: "POST", path: () => "", body: draftBody() },
  { method: "POST", path: () => "/audience-preview", body: { audience: { type: "all" } } },
  { method: "GET", path: (id) => `/${id}` },
  { method: "PATCH", path: (id) => `/${id}`, body: { question: "Autre question ?" } },
  { method: "DELETE", path: (id) => `/${id}` },
  { method: "POST", path: (id) => `/${id}/send` },
  { method: "POST", path: (id) => `/${id}/close` },
  { method: "POST", path: (id) => `/${id}/reopen` },
  { method: "GET", path: (id) => `/${id}/results` },
  { method: "GET", path: (id) => `/${id}/recipients` },
  { method: "GET", path: (id) => `/${id}/export.csv` },
];

describe("droits", () => {
  it.each(["joueur", "parent", "coach", "tables"])("%s : 403 POLL_MANAGER_REQUIRED sur chaque route", async (who) => {
    const poll = await sentPoll();
    for (const route of ALL_ROUTES) {
      const res = await polls(route.path(poll.id), { method: route.method, body: route.body, as: who });
      expect(res.status, `${route.method} ${route.path(poll.id)}`).toBe(403);
      expect(await errorCode(res)).toBe("POLL_MANAGER_REQUIRED");
    }
  });

  it("sans jeton : 401 ; autre club : 404 sur chaque route", async () => {
    const poll = await sentPoll();
    expect((await call(`/v1/clubs/${CLUB_A.id}/polls`)).status).toBe(401);
    for (const route of ALL_ROUTES) {
      const res = await polls(route.path(poll.id), { method: route.method, body: route.body, as: "adminb" });
      expect(res.status, `${route.method} ${route.path(poll.id)}`).toBe(404);
    }
  });

  it("correspondant_club : tout, sauf l'export CSV", async () => {
    const sent = await sentPoll();
    const as = "corr";
    expect((await polls("/categories", { as })).status).toBe(200);
    expect((await polls("", { as })).status).toBe(200);
    expect((await polls("/audience-preview", { method: "POST", body: { audience: { type: "all" } }, as })).status).toBe(200);
    expect((await polls(`/${sent.id}`, { as })).status).toBe(200);
    expect((await polls(`/${sent.id}/results`, { as })).status).toBe(200);
    expect((await polls(`/${sent.id}/recipients`, { as })).status).toBe(200);
    const draft = await createPoll({}, as);
    expect((await polls(`/${draft.id}`, { method: "PATCH", body: { question: "Autre question ?" }, as })).status).toBe(200);
    expect((await polls(`/${draft.id}/send`, { method: "POST", as })).status).toBe(200);
    expect((await polls(`/${draft.id}/close`, { method: "POST", as })).status).toBe(200);
    const other = await createPoll({}, as);
    expect((await polls(`/${other.id}`, { method: "DELETE", as })).status).toBe(204);
    const exported = await polls(`/${sent.id}/export.csv`, { as });
    expect(exported.status).toBe(403);
    expect(await errorCode(exported)).toBe("POLL_EXPORT_ADMIN_ONLY");
  });

  it("club_admin : 200 partout, export compris", async () => {
    const poll = await sentPoll();
    expect((await polls(`/${poll.id}/export.csv`)).status).toBe(200);
    expect((await polls(`/${poll.id}/results`)).status).toBe(200);
  });
});

describe("catégories et brouillons", () => {
  it("liste les catégories des licenciés actifs, « Sans catégorie » en dernier", async () => {
    const res = await json<{ categories: { category: string | null; label: string; count: number }[] }>(await polls("/categories"));
    expect(res.categories).toEqual([
      { category: "U9", label: "U9", count: 1 },
      { category: "U11", label: "U11", count: 2 },
      { category: "U15", label: "U15", count: 1 },
      { category: "Seniors", label: "Seniors", count: 1 },
      { category: null, label: "Sans catégorie", count: 1 },
    ]);
  });

  it("crée, relit, modifie et supprime un brouillon", async () => {
    const poll = await createPoll({ details: "Au gymnase" });
    expect(poll).toMatchObject({ status: "draft", open: false, scope: "club", details: "Au gymnase", targeted: null });
    expect(poll.options.map((o) => o.label)).toEqual(["Vendredi", "Samedi"]);

    const patched = await json<PollDto>(await polls(`/${poll.id}`, { method: "PATCH", body: { question: "Quel soir ?", options: ["Jeudi", "Vendredi", "Samedi"] } }));
    expect(patched.question).toBe("Quel soir ?");
    expect(patched.options.map((o) => o.label)).toEqual(["Jeudi", "Vendredi", "Samedi"]);
    expect(state.clubPollOptions).toHaveLength(3);

    expect((await polls(`/${poll.id}`, { method: "DELETE" })).status).toBe(204);
    expect(state.clubPolls).toHaveLength(0);
    expect((await polls(`/${poll.id}`)).status).toBe(404);
  });

  it("validations : options, texte libre, date, catégorie, équipe", async () => {
    const bad = async (over: Record<string, unknown>, status = 400) => {
      const res = await polls("", { method: "POST", body: draftBody(over) });
      expect(res.status, JSON.stringify(over)).toBe(status);
      return errorCode(res);
    };
    await bad({ options: ["Seul"] });
    await bad({ options: [] });
    await bad({ options: ["Oui", "oui"] });
    await bad({ options: Array.from({ length: 21 }, (_, i) => `Choix ${i}`) });
    await bad({ options: ["Oui", "x".repeat(121)] });
    await bad({ answerType: "text", options: ["Oui", "Non"] });
    await bad({ question: "" });
    await bad({ question: "x".repeat(201) });
    await bad({ details: "x".repeat(1001) });
    expect(await bad({ closesAt: inDays(-1) })).toBe("CLOSES_AT_PAST");
    expect(await bad({ audience: { type: "categories", categories: ["U7"] } })).toBe("UNKNOWN_CATEGORY");
    expect(await bad({ audience: { type: "categories", categories: ["U11", "Benjamins"] } })).toBe("UNKNOWN_CATEGORY");
    expect(await bad({ audience: { type: "categories", categories: [] } })).toBe("AUDIENCE_EMPTY");
    expect(await bad({ audience: { type: "teams", teamIds: [TB] } })).toBe("UNKNOWN_TEAM");
    expect(await bad({ audience: { type: "all", categories: ["U11"] } })).toBe("AUDIENCE_INVALID");
    expect(await bad({ scope: "team" })).toBe("BAD_REQUEST");

    const text = await polls("", { method: "POST", body: draftBody({ answerType: "text", options: undefined }) });
    expect(text.status).toBe(201);
    expect((await json<PollDto>(text)).options).toEqual([]);
    const sansCategorie = await polls("", { method: "POST", body: draftBody({ audience: { type: "categories", categories: [null, "U11"] } }) });
    expect(sansCategorie.status).toBe(201);
    expect((await json<PollDto>(sansCategorie)).audience.categories).toEqual(["U11", null]);
  });

  it("visibilité des résultats et relance automatique : défauts, validation, modification", async () => {
    const poll = await createPoll();
    expect(poll).toMatchObject({ resultsVisibility: "staff", autoRemind: true });
    expect(state.clubPolls[0]).toMatchObject({ results_visibility: "staff", auto_remind: true });

    const bad = await polls("", { method: "POST", body: draftBody({ resultsVisibility: "public" }) });
    expect(bad.status).toBe(400);
    expect((await polls("", { method: "POST", body: draftBody({ autoRemind: "oui" }) })).status).toBe(400);
    expect((await polls(`/${poll.id}`, { method: "PATCH", body: { resultsVisibility: "public" } })).status).toBe(400);

    const explicit = await createPoll({ resultsVisibility: "respondents", autoRemind: false });
    expect(explicit).toMatchObject({ resultsVisibility: "respondents", autoRemind: false });

    const patched = await json<PollDto>(await polls(`/${poll.id}`, { method: "PATCH", body: { resultsVisibility: "respondents", autoRemind: false } }));
    expect(patched).toMatchObject({ resultsVisibility: "respondents", autoRemind: false });
    const list = await json<{ polls: PollDto[] }>(await polls(""));
    expect(list.polls.find((p) => p.id === poll.id)).toMatchObject({ resultsVisibility: "respondents", autoRemind: false });

    await polls(`/${poll.id}/send`, { method: "POST" });
    for (const body of [{ resultsVisibility: "staff" }, { autoRemind: true }]) {
      const res = await polls(`/${poll.id}`, { method: "PATCH", body });
      expect(res.status).toBe(409);
      expect(await errorCode(res)).toBe("POLL_ALREADY_SENT");
    }
    expect(state.clubPolls.find((p) => p.id === poll.id)).toMatchObject({ results_visibility: "respondents", auto_remind: false });
  });

  it("un sondage envoyé ne se modifie ni ne se renvoie plus (mais se supprime : voir delete.test.ts)", async () => {
    const poll = await sentPoll();
    for (const res of [await polls(`/${poll.id}`, { method: "PATCH", body: { question: "Autre ?" } }), await polls(`/${poll.id}/send`, { method: "POST" })]) {
      expect(res.status).toBe(409);
      expect(await errorCode(res)).toBe("POLL_ALREADY_SENT");
    }
  });

  it("aperçu d'audience : effectifs sans rien écrire", async () => {
    const all = await json<{ targeted: number; reachable: number; unreachable: number }>(await polls("/audience-preview", { method: "POST", body: { audience: { type: "all" } } }));
    expect(all).toEqual({ targeted: 6, reachable: 3, unreachable: 3 });
    const u11 = await json<typeof all>(await polls("/audience-preview", { method: "POST", body: { audience: { type: "categories", categories: ["U11"] } } }));
    expect(u11).toEqual({ targeted: 2, reachable: 0, unreachable: 2 });
    const none = await json<typeof all>(await polls("/audience-preview", { method: "POST", body: { audience: { type: "categories", categories: [null] } } }));
    expect(none).toEqual({ targeted: 1, reachable: 1, unreachable: 0 });
    const teams = await json<typeof all>(await polls("/audience-preview", { method: "POST", body: { audience: { type: "teams", teamIds: [T15, TSE] } } }));
    expect(teams).toEqual({ targeted: 2, reachable: 2, unreachable: 0 });
    expect((await polls("/audience-preview", { method: "POST", body: { audience: { type: "categories", categories: ["U7"] } } })).status).toBe(400);
    expect(state.clubPolls).toHaveLength(0);
    expect(state.clubPollRecipients).toHaveLength(0);
    expect(state.reachableLicencieIdsCalls.every((c) => c.p_club_id === CLUB_A.id)).toBe(true);
  });

  it("audience staff : public_admin, public_coordinator ou public_coach", async () => {
    state.licencies.find((l) => l.id === ANA)!.public_coach = true;
    state.licencies.find((l) => l.id === BEN)!.public_admin = true;
    state.licencies.find((l) => l.id === FAY)!.public_coordinator = true;
    const preview = await json<{ targeted: number; reachable: number }>(await polls("/audience-preview", { method: "POST", body: { audience: { type: "staff" } } }));
    expect(preview).toEqual({ targeted: 3, reachable: 2, unreachable: 1 });
  });
});

describe("envoi", () => {
  it("fige les destinataires ; un lien `request` et un lien expiré ne sont pas joignables ; un compte sans jeton push l'est", async () => {
    const sent = await sentPoll();
    expect(sent).toMatchObject({ status: "sent", open: true, targeted: 6, reachable: 3 });
    const byId = new Map(state.clubPollRecipients.map((r) => [r.licencie_id, r]));
    expect([...byId.keys()].sort()).toEqual([ANA, BEN, CLEO, DAN, EVA, FAY].sort());
    expect(byId.get(ANA)).toMatchObject({ reachable: true, category: "U15", team_id: T15 });
    expect(byId.get(BEN)).toMatchObject({ reachable: true, category: null, team_id: null });
    expect(byId.get(CLEO)).toMatchObject({ reachable: false, category: "U11" });
    expect(byId.get(DAN)).toMatchObject({ reachable: false, category: "U11" });
    expect(byId.get(EVA)).toMatchObject({ reachable: true, category: "Seniors" });
    expect(byId.get(FAY)).toMatchObject({ reachable: false, category: "U9" });
    expect(state.accountPushTokens).toHaveLength(0);

    // Figé : une arrivée tardive ne change ni les effectifs ni les destinataires.
    state.licencies.push(lic(LATE, "Léa", "Tardive", { team_id: T15 }));
    state.accountLinks.push({ id: "late", club_id: CLUB_A.id, user_id: "u-late", licencie_id: LATE, status: "active", source: "personal_link" });
    const results = await json<PollResultsDto>(await polls(`/${sent.id}/results`));
    expect(results.totals).toMatchObject({ targeted: 6, reachable: 3 });
    expect((await json<PollDto>(await polls(`/${sent.id}`))).targeted).toBe(6);
    expect(state.clubPollRecipients).toHaveLength(6);
    const preview = await json<{ targeted: number }>(await polls("/audience-preview", { method: "POST", body: { audience: { type: "all" } } }));
    expect(preview.targeted).toBe(7);
  });

  it("notifie une fois, les seuls joignables, sans la question", async () => {
    const question = "Question confidentielle sur la cotisation ?";
    const sent = await sentPoll({ question });
    expect(notifyMock).toHaveBeenCalledTimes(1);
    const input = (notifyMock.mock.calls[0] as unknown as [unknown, { clubId: string; kind: string; dedupeKey: string; licencieIds: string[]; title: string; body: string; path: (slug: string) => string }])[1];
    expect(input.clubId).toBe(CLUB_A.id);
    expect(input.kind).toBe("POLL_NEW");
    expect(input.dedupeKey).toBe(`poll:${sent.id}:new`);
    expect([...input.licencieIds].sort()).toEqual([ANA, BEN, EVA].sort());
    expect(input.title).toBe("Sondage du club");
    expect(input.body).toBe("Le club te pose une question, réponds dans l'app.");
    expect(`${input.title} ${input.body} ${input.path("club-a")}`).not.toContain("confidentielle");
    expect(input.path("club-a")).toBe(`/public/club-a/sondages/${sent.id}`);

    await polls(`/${sent.id}/send`, { method: "POST" });
    expect(notifyMock).toHaveBeenCalledTimes(1);
  });

  it("sondage du club : le créateur, s'il est destinataire, est notifié à l'envoi comme les autres (lot 8a : seuls les sondages d'équipe l'excluent)", async () => {
    // L'admin signe avec la fiche d'Ana (joignable, destinataire de « tous »).
    (state.memberships.find((m) => m.id === "55555555-5555-4555-8555-000000000001") as { licencie_id?: string }).licencie_id = ANA;
    const sent = await sentPoll();
    expect(state.clubPolls.find((p) => p.id === sent.id)).toMatchObject({ scope: "club", created_by_licencie_id: ANA });
    const input = (notifyMock.mock.calls[0] as unknown as [unknown, { licencieIds: string[] }])[1];
    expect([...input.licencieIds].sort()).toEqual([ANA, BEN, EVA].sort());
  });

  it("audience sans joignable : 409 POLL_EMPTY_AUDIENCE, le brouillon reste un brouillon", async () => {
    const poll = await createPoll({ audience: { type: "categories", categories: ["U11"] } });
    const res = await polls(`/${poll.id}/send`, { method: "POST" });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("POLL_EMPTY_AUDIENCE");
    expect(notifyMock).not.toHaveBeenCalled();
    expect(state.clubPollRecipients).toHaveLength(0);
    expect((await json<PollDto>(await polls(`/${poll.id}`))).status).toBe("draft");
  });

  it("date de fin passée au moment de l'envoi : 409", async () => {
    const poll = await createPoll();
    state.clubPolls[0]!.closes_at = inDays(-1);
    const res = await polls(`/${poll.id}/send`, { method: "POST" });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe("POLL_CLOSES_AT_PAST");
  });

  it("clôture : sent → closed, une seule fois ; ouvert se calcule avec la date de fin", async () => {
    const sent = await sentPoll();
    expect((await json<PollDto>(await polls(`/${sent.id}/close`, { method: "POST" }))).status).toBe("closed");
    const again = await polls(`/${sent.id}/close`, { method: "POST" });
    expect(again.status).toBe(409);
    expect(await errorCode(again)).toBe("POLL_ALREADY_CLOSED");

    const other = await sentPoll();
    state.clubPolls.find((p) => p.id === other.id)!.closes_at = inDays(-1);
    expect(await json<PollDto>(await polls(`/${other.id}`))).toMatchObject({ status: "sent", open: false });

    const draft = await createPoll();
    expect((await polls(`/${draft.id}/close`, { method: "POST" })).status).toBe(409);
  });
});

describe("résultats", () => {
  it("par catégorie : surclassé compté dans l'équipe, « Sans catégorie », filtre cohérent", async () => {
    const sent = await sentPoll();
    const [vendredi, samedi] = sent.options;
    answer(sent.id, ANA, { option_ids: [vendredi!.id] });
    answer(sent.id, BEN, { option_ids: [samedi!.id] });
    answer(sent.id, EVA, { option_ids: [vendredi!.id] });

    const all = await json<PollResultsDto>(await polls(`/${sent.id}/results`));
    expect(all.totals).toEqual({ targeted: 6, reachable: 3, unreachable: 3, answered: 3, noResponse: 0, unreachableNoResponse: 3 });
    expect(all.options.map((o) => [o.label, o.count])).toEqual([["Vendredi", 2], ["Samedi", 1]]);
    expect(all.reminders).toEqual({ used: 0, max: 3, nextAllowedAt: null, history: [] });
    expect(all.byCategory.map((c) => [c.category, c.label, c.targeted, c.reachable, c.answered])).toEqual([
      ["U9", "U9", 1, 0, 0],
      ["U11", "U11", 2, 0, 0],
      ["U15", "U15", 1, 1, 1],
      ["Seniors", "Seniors", 1, 1, 1],
      [null, "Sans catégorie", 1, 1, 1],
    ]);
    expect(all.byCategory.find((c) => c.category === "U15")!.options.map((o) => o.count)).toEqual([1, 0]);

    const filtered = await json<PollResultsDto>(await polls(`/${sent.id}/results?categories=U15,_none`));
    expect(filtered.totals).toEqual({ targeted: 2, reachable: 2, unreachable: 0, answered: 2, noResponse: 0, unreachableNoResponse: 0 });
    expect(filtered.byCategory.map((c) => c.category)).toEqual(["U15", null]);
    expect(filtered.options.map((o) => o.count)).toEqual([1, 1]);
    expect(filtered.byCategory.reduce((n, c) => n + c.targeted, 0)).toBe(filtered.totals.targeted);

    const unknown = await polls(`/${sent.id}/results?categories=U7`);
    expect(unknown.status).toBe(400);
    expect(await errorCode(unknown)).toBe("UNKNOWN_CATEGORY");
  });

  it("un brouillon n'a pas de résultats ; sondage à texte libre : options vides", async () => {
    const draft = await createPoll();
    expect((await polls(`/${draft.id}/results`)).status).toBe(409);
    const text = await sentPoll({ answerType: "text", options: undefined });
    answer(text.id, ANA, { text_answer: "Une idée" });
    const results = await json<PollResultsDto>(await polls(`/${text.id}/results`));
    expect(results.options).toEqual([]);
    expect(results.totals.answered).toBe(1);
    expect(results.byCategory.every((c) => c.options.length === 0)).toBe(true);
  });
});

describe("destinataires", () => {
  it("filtres, recherche et pagination par curseur", async () => {
    const sent = await sentPoll();
    const [vendredi] = sent.options;
    answer(sent.id, ANA, { option_ids: [vendredi!.id] });
    answer(sent.id, EVA, { option_ids: [vendredi!.id] });
    const list = async (query = "") => json<PollRecipientListDto>(await polls(`/${sent.id}/recipients${query}`));
    const names = (r: PollRecipientListDto) => r.recipients.map((x) => x.firstName);

    expect(names(await list())).toEqual(["Cléo", "Ben", "Dan", "Fay", "Ana", "Eva"].sort((a, b) => ({ Ana: "Martin", Ben: "Durand", Cléo: "Bernard", Dan: "Petit", Eva: "Roux", Fay: "Moreau" }[a]!).localeCompare({ Ana: "Martin", Ben: "Durand", Cléo: "Bernard", Dan: "Petit", Eva: "Roux", Fay: "Moreau" }[b]!, "fr")));
    expect(names(await list("?status=answered")).sort()).toEqual(["Ana", "Eva"]);
    expect(names(await list("?status=no_response")).sort()).toEqual(["Ben"]);
    expect(names(await list("?status=unreachable")).sort()).toEqual(["Cléo", "Dan", "Fay"]);
    expect(names(await list(`?status=option:${vendredi!.id}`)).sort()).toEqual(["Ana", "Eva"]);
    expect(names(await list("?categories=U11"))).toEqual(["Cléo", "Dan"]);
    expect(names(await list("?categories=_none"))).toEqual(["Ben"]);
    expect(names(await list("?q=cleo"))).toEqual(["Cléo"]);
    expect(names(await list("?q=ROUX"))).toEqual(["Eva"]);

    const first = await list("?limit=4");
    expect(first.recipients).toHaveLength(4);
    expect(first.total).toBe(6);
    expect(first.nextCursor).toBe("4");
    const second = await list(`?limit=4&cursor=${first.nextCursor}`);
    expect(second.recipients).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.recipients, ...second.recipients].map((r) => r.licencieId)).size).toBe(6);

    const ana = (await list("?q=ana")).recipients[0]!;
    expect(ana).toMatchObject({ category: "U15", team: { id: T15 }, reachable: true, response: { optionLabels: ["Vendredi"], text: null } });
    expect(ana.answeredAt).toBe("2026-12-12T10:00:00.000Z");

    for (const bad of ["?status=nimporte", `?status=option:${T11}`, "?cursor=abc", "?cursor=-1"]) expect((await polls(`/${sent.id}/recipients${bad}`)).status, bad).toBe(400);
    expect((await polls(`/${sent.id}/recipients?categories=U7`)).status).toBe(400);
    const draft = await createPoll();
    expect((await polls(`/${draft.id}/recipients`)).status).toBe(409);
  });
});

describe("export CSV", () => {
  it("en-tête, BOM, échappement (virgule, guillemet, retour à la ligne) et formules neutralisées", async () => {
    const text = await sentPoll({ answerType: "text", options: undefined });
    answer(text.id, ANA, { text_answer: 'Oui, "bien sûr"\nà samedi' });
    answer(text.id, EVA, { text_answer: "=1+1" });
    const res = await polls(`/${text.id}/export.csv`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toContain("attachment");
    const bytes = new Uint8Array(await res.clone().arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const body = await res.text();
    expect(body.startsWith("Prénom,Nom,Catégorie,Équipe,Titre,Joignable,Réponse,Date de réponse\r\n")).toBe(true);
    expect(body).toContain('Ana,Martin,U15,U15 1 (F),Repas du club,Oui,"Oui, ""bien sûr""\nà samedi",2026-12-12T10:00:00.000Z\r\n');
    expect(body).toContain("Eva,Roux,Seniors,Seniors 1 (M),Repas du club,Oui,'=1+1,2026-12-12T10:00:00.000Z\r\n");
    expect(body).toContain("Ben,Durand,Sans catégorie,,Repas du club,Oui,,\r\n");
    expect(body).toContain("Fay,Moreau,U9,,Repas du club,Non,,\r\n");
  });

  it("choix multiples : libellés séparés par « | »", async () => {
    const sent = await sentPoll({ answerType: "multiple" });
    answer(sent.id, ANA, { option_ids: sent.options.map((o) => o.id) });
    expect(await (await polls(`/${sent.id}/export.csv`)).text()).toContain(",Oui,Vendredi | Samedi,");
  });
});

describe("aucune donnée personnelle ne sort", () => {
  it("ni recipients, ni results, ni sondage, ni export ne contiennent e-mail, téléphone, numéro de licence ou date de naissance", async () => {
    const sent = await sentPoll();
    answer(sent.id, ANA, { option_ids: [sent.options[0]!.id] });
    const bodies = await Promise.all(
      [`/${sent.id}`, `/${sent.id}/recipients`, `/${sent.id}/recipients?limit=200&q=a`, `/${sent.id}/results`, `/${sent.id}/results?categories=U15`, `/${sent.id}/export.csv`, "", "/categories"].map(async (path) => (await polls(path)).text()),
    );
    expect(bodies.every((b) => b.length > 2)).toBe(true);
    for (const body of bodies) for (const sentinel of SENTINELS) expect(body).not.toContain(sentinel);
    for (const body of bodies.slice(1, 3)) {
      for (const key of ["email", "phone", "licenseNumber", "license_number", "birthDate", "birth_date"]) expect(body).not.toContain(key);
    }
  });
});

describe("compteurs : seuls les joignables sans réponse restent à relancer", () => {
  const rid = (n: number) => `99999999-9999-4999-8999-${String(n).padStart(12, "0")}`;
  const POLL = "aaaaaaaa-1111-4111-8111-000000000001";

  /** 17 ciblés : R01–R14 joignables (R01–R08 en U15, le reste sans catégorie), R15–R17 non joignables. */
  function seedSeventeen() {
    state.clubPolls.push({
      id: POLL, club_id: CLUB_A.id, scope: "club", question: "Q ?", details: null, answer_type: "single", audience_type: "all", audience_categories: [], audience_no_category: false, audience_team_ids: [],
      status: "sent", results_visibility: "staff", auto_remind: true, closes_at: inDays(5), sent_at: inDays(-1), closed_at: null, created_at: inDays(-2), updated_at: inDays(-1), targeted_count: 17, reachable_count: 14,
    });
    for (let n = 1; n <= 17; n += 1) {
      state.clubPollRecipients.push({ poll_id: POLL, club_id: CLUB_A.id, licencie_id: rid(n), category: n <= 8 ? "U15" : null, team_id: null, reachable: n <= 14 });
    }
    state.clubPollOptions.push({ id: "bbbbbbbb-1111-4111-8111-000000000001", poll_id: POLL, club_id: CLUB_A.id, position: 0, label: "Oui" });
    // R01 (joignable) et R15 (non joignable à l'envoi) ont répondu.
    answer(POLL, rid(1), { option_ids: ["bbbbbbbb-1111-4111-8111-000000000001"] });
    answer(POLL, rid(15), { option_ids: ["bbbbbbbb-1111-4111-8111-000000000001"] });
  }

  it("17 ciblés, 14 joignables, une réponse de chaque côté : answered 2, noResponse 13, unreachableNoResponse 2", async () => {
    seedSeventeen();
    const results = await json<PollResultsDto>(await polls(`/${POLL}/results`));
    expect(results.totals).toEqual({ targeted: 17, reachable: 14, unreachable: 3, answered: 2, noResponse: 13, unreachableNoResponse: 2 });
    const u15 = results.byCategory.find((c) => c.category === "U15")!;
    const none = results.byCategory.find((c) => c.category === null)!;
    expect([u15.targeted, u15.reachable, u15.answered, u15.noResponse, u15.unreachableNoResponse]).toEqual([8, 8, 1, 7, 0]);
    expect([none.targeted, none.reachable, none.answered, none.noResponse, none.unreachableNoResponse]).toEqual([9, 6, 1, 6, 2]);
    expect(results.byCategory.reduce((n, c) => n + c.noResponse, 0)).toBe(results.totals.noResponse);
    expect(results.byCategory.reduce((n, c) => n + c.unreachableNoResponse, 0)).toBe(results.totals.unreachableNoResponse);
    // Filtré par catégorie : mêmes règles.
    const filtered = await json<PollResultsDto>(await polls(`/${POLL}/results?categories=_none`));
    expect(filtered.totals).toMatchObject({ targeted: 9, answered: 1, noResponse: 6, unreachableNoResponse: 2 });
  });

  it("liste admin : un brouillon renvoie 0 et 0 ; un sondage envoyé compte answered 2 et noResponse 13", async () => {
    seedSeventeen();
    const draft = await createPoll();
    const { polls: list } = await json<{ polls: PollDto[] }>(await polls());
    expect(list.find((p) => p.id === draft.id)).toMatchObject({ answered: 0, noResponse: 0 });
    expect(list.find((p) => p.id === POLL)).toMatchObject({ targeted: 17, reachable: 14, answered: 2, noResponse: 13 });
  });

  it("filtre status : no_response = joignables sans réponse, unreachable = non joignables sans réponse, answered inchangé", async () => {
    seedSeventeen();
    const total = async (status: string) => (await json<PollRecipientListDto>(await polls(`/${POLL}/recipients?status=${status}&limit=200`))).total;
    expect(await total("no_response")).toBe(13);
    expect(await total("unreachable")).toBe(2);
    expect(await total("answered")).toBe(2);
    const noResponse = await json<PollRecipientListDto>(await polls(`/${POLL}/recipients?status=no_response&limit=200`));
    expect(noResponse.recipients.every((r) => r.reachable && r.response === null)).toBe(true);
  });
});

describe("relance des joignables sans réponse", () => {
  // Départ = maintenant (les liens et sessions du jeu d'essai expirent par rapport à l'horloge réelle).
  let base = new Date();
  const hours = (n: number) => new Date(base.getTime() + n * 3_600_000);
  const remind = (pollId: string, body: Record<string, unknown> = {}, as = "admin") => polls(`/${pollId}/remind`, { method: "POST", body, as });
  const sent = () => (notifyMock.mock.calls as unknown as [unknown, { kind: string; dedupeKey: string; licencieIds: string[]; title: string; body: string; path: (slug: string) => string }][]).map((c) => c[1]).filter((n) => n.kind === "POLL_REMINDER");

  beforeEach(() => {
    base = new Date();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(base);
  });
  afterEach(() => vi.useRealTimers());

  it("sondage du club : le créateur, destinataire sans réponse, est relancé comme les autres", async () => {
    (state.memberships.find((m) => m.id === "55555555-5555-4555-8555-000000000001") as { licencie_id?: string }).licencie_id = ANA;
    const poll = await sentPoll();
    const res = await remind(poll.id);
    expect((await json<PollRemindResultDto>(res)).reminded).toBe(3);
    expect([...sent()[0]!.licencieIds].sort()).toEqual([ANA, BEN, EVA].sort());
  });

  it("enregistre la relance (joignables sans réponse seulement) et notifie sans texte libre", async () => {
    const poll = await sentPoll();
    answer(poll.id, ANA, { option_ids: [poll.options[0]!.id] });
    const res = await remind(poll.id, { message: "  MESSAGE-SENTINELLE  " });
    expect(res.status).toBe(200);
    const body = await json<PollRemindResultDto>(res);
    expect(body.reminded).toBe(2);
    // Cléo, Dan et Fay ne sont pas joignables ; Ana a répondu.
    expect(state.responseReminders).toHaveLength(1);
    const row = state.responseReminders[0]!;
    expect(row).toMatchObject({ club_id: CLUB_A.id, subject_type: "club_poll", subject_id: poll.id, automatic: false, sent_by_user_id: "admin", message: "MESSAGE-SENTINELLE" });
    expect([...(row.licencie_ids as string[])].sort()).toEqual([BEN, EVA].sort());

    const [notification] = sent();
    expect(sent()).toHaveLength(1);
    expect(notification).toMatchObject({ dedupeKey: `reminder:${row.id}`, title: "Réponse attendue", body: "Le club attend ta réponse à un sondage." });
    expect([...notification!.licencieIds].sort()).toEqual([BEN, EVA].sort());
    expect(notification!.path("club-a")).toBe(`/public/club-a/sondages/${poll.id}`);
    expect(JSON.stringify(notifyMock.mock.calls.map((c) => (c as unknown as [unknown, unknown])[1]))).not.toContain("MESSAGE-SENTINELLE");
    expect(body.reminders.history[0]).toMatchObject({ automatic: false, count: 2, message: "MESSAGE-SENTINELLE" });
  });

  it("12 h entre deux relances (409 REMIND_TOO_SOON + nextAllowedAt), 3 au plus (REMIND_LIMIT_REACHED)", async () => {
    const poll = await sentPoll();
    expect((await remind(poll.id)).status).toBe(200);
    vi.setSystemTime(hours(11));
    const early = await remind(poll.id);
    expect(early.status).toBe(409);
    expect(await early.json()).toMatchObject({ error: { code: "REMIND_TOO_SOON", details: { nextAllowedAt: hours(12).toISOString() } } });
    vi.setSystemTime(hours(12));
    expect((await remind(poll.id)).status).toBe(200);
    vi.setSystemTime(hours(24));
    expect((await remind(poll.id)).status).toBe(200);
    vi.setSystemTime(hours(40));
    const fourth = await remind(poll.id);
    expect(fourth.status).toBe(409);
    expect(await errorCode(fourth)).toBe("REMIND_LIMIT_REACHED");
    expect(state.responseReminders).toHaveLength(3);
    expect(sent()).toHaveLength(3);
  });

  it("filtre par catégorie (`null` = Sans catégorie) et par sélection ; un identifiant non éligible est ignoré", async () => {
    const poll = await sentPoll();
    const targets = () => [...(state.responseReminders.at(-1)!.licencie_ids as string[])].sort();
    expect((await remind(poll.id, { categories: ["Seniors"] })).status).toBe(200);
    expect(targets()).toEqual([EVA]);
    vi.setSystemTime(hours(13));
    expect((await remind(poll.id, { categories: [null] })).status).toBe(200);
    expect(targets()).toEqual([BEN]);
    vi.setSystemTime(hours(26));
    expect((await remind(poll.id, { licencieIds: [BEN, CLEO, ZOE] })).status).toBe(200);
    expect(targets()).toEqual([BEN]);
    vi.setSystemTime(hours(40));
    const unknown = await remind(poll.id, { categories: ["U7"] });
    expect(unknown.status).toBe(400);
  });

  it("aucun éligible → 409 NOTHING_TO_REMIND, sans ligne ni notification", async () => {
    const poll = await sentPoll();
    for (const body of [{ licencieIds: [CLEO] }, { licencieIds: [ZOE] }, { categories: ["U9"] }]) {
      const res = await remind(poll.id, body);
      expect(res.status).toBe(409);
      expect(await errorCode(res)).toBe("NOTHING_TO_REMIND");
    }
    for (const id of [ANA, BEN, EVA]) answer(poll.id, id, { option_ids: [poll.options[0]!.id] });
    expect(await errorCode(await remind(poll.id))).toBe("NOTHING_TO_REMIND");
    expect(state.responseReminders).toHaveLength(0);
    expect(sent()).toHaveLength(0);
  });

  it("brouillon → 409 POLL_NOT_SENT ; clos à la main ou échu → 409 POLL_CLOSED", async () => {
    const draft = await createPoll();
    expect(await errorCode(await remind(draft.id))).toBe("POLL_NOT_SENT");
    const closed = await sentPoll();
    await polls(`/${closed.id}/close`, { method: "POST" });
    expect(await errorCode(await remind(closed.id))).toBe("POLL_CLOSED");
    const expiring = await sentPoll();
    vi.setSystemTime(new Date(Date.parse(expiring.closesAt) + 1000));
    expect(await errorCode(await remind(expiring.id))).toBe("POLL_CLOSED");
    expect(state.responseReminders).toHaveLength(0);
  });

  it("rôles : club_admin et correspondant_club 200 ; coach, joueur, parent et tables 403 POLL_MANAGER_REQUIRED", async () => {
    const poll = await sentPoll();
    expect((await remind(poll.id, {}, "corr")).status).toBe(200);
    for (const who of ["coach", "joueur", "parent", "tables"]) {
      const res = await remind(poll.id, {}, who);
      expect(res.status, who).toBe(403);
      expect(await errorCode(res)).toBe("POLL_MANAGER_REQUIRED");
    }
    expect(state.responseReminders).toHaveLength(1);
  });

  it("message de plus de 300 caractères → 400 ; vide → null", async () => {
    const poll = await sentPoll();
    expect((await remind(poll.id, { message: "x".repeat(301) })).status).toBe(400);
    expect((await remind(poll.id, { message: "   " })).status).toBe(200);
    expect(state.responseReminders[0]!.message).toBeNull();
  });

  it("results.reminders : historique, auteur, answeredSince exact (réponses postérieures à CHAQUE relance)", async () => {
    const poll = await sentPoll();
    const option = poll.options[0]!.id;
    const answerAt = (id: string, at: Date) => state.clubPollResponses.push({ poll_id: poll.id, club_id: CLUB_A.id, licencie_id: id, option_ids: [option], text_answer: null, answered_via: "account", answered_at: at.toISOString() });
    await remind(poll.id, { message: "Premier rappel" }); // t = 0 : Ana, Ben et Eva
    answerAt(BEN, hours(1));
    vi.setSystemTime(hours(13));
    await remind(poll.id); // t = 13 h : Ana et Eva
    answerAt(EVA, hours(14));
    vi.setSystemTime(hours(15));

    const results = await json<PollResultsDto>(await polls(`/${poll.id}/results`));
    expect(results.reminders).toMatchObject({ used: 2, max: 3, nextAllowedAt: hours(25).toISOString() });
    expect(results.reminders.history.map((h) => [h.at, h.count, h.recipients, h.answeredSince, h.automatic])).toEqual([
      [hours(13).toISOString(), 2, 2, 1, false], // Ana et Eva ; seule Eva a répondu depuis
      [hours(0).toISOString(), 3, 3, 2, false], // Ana, Ben et Eva ; Ben et Eva ont répondu depuis
    ]);
    expect(results.reminders.history[1]!.message).toBe("Premier rappel");
    expect(results.totals).toMatchObject({ answered: 2, noResponse: 1 }); // Ana n'a jamais répondu
  });

  it("sentinelles : ni e-mail, ni téléphone, ni licence dans l'historique ; le message libre n'est que dans l'historique", async () => {
    const poll = await sentPoll();
    await remind(poll.id, { message: "MESSAGE-SENTINELLE" });
    const text = await (await polls(`/${poll.id}/results`)).text();
    expect(text).toContain("MESSAGE-SENTINELLE");
    for (const sentinel of SENTINELS) expect(text).not.toContain(sentinel);
    expect(JSON.stringify(notifyMock.mock.calls.map((c) => (c as unknown as [unknown, unknown])[1]))).not.toContain("MESSAGE-SENTINELLE");
  });
});

describe("équipes proposables", () => {
  const X1 = "77777777-7777-4777-8777-0000000000a1"; // active, 2 licenciés actifs dont 1 joignable, + 1 inactif
  const X2 = "77777777-7777-4777-8777-0000000000a2"; // active, aucun licencié
  const X3 = "77777777-7777-4777-8777-0000000000a3"; // inactive, avec licenciés
  const L1 = "66666666-6666-4666-8666-0000000000a1";
  const L2 = "66666666-6666-4666-8666-0000000000a2";
  const L3 = "66666666-6666-4666-8666-0000000000a3";
  const L4 = "66666666-6666-4666-8666-0000000000a4";
  type TeamOption = { id: string; name: string; category: string | null; sexe: string | null; targeted: number; reachable: number };

  beforeEach(() => {
    state.teams.push(
      { id: X1, club_id: CLUB_A.id, name: "U17 1", category: "U17", sexe: "F", numero_equipe: "1", active: true },
      { id: X2, club_id: CLUB_A.id, name: "3x3 1", category: "U15", sexe: null, numero_equipe: "1", active: true },
      { id: X3, club_id: CLUB_A.id, name: "Ancienne 1", category: "U17", sexe: null, numero_equipe: "1", active: false },
    );
    state.licencies.push(
      lic(L1, "Lou", "Un", { team_id: X1 }),
      lic(L2, "Léa", "Deux", { team_id: X1 }),
      lic(L3, "Max", "Inactif", { team_id: X1, active: false }),
      lic(L4, "Noa", "Ancienne", { team_id: X3 }),
    );
    state.accountLinks.push({ id: `u-l1-${L1}`, club_id: CLUB_A.id, user_id: "u-l1", licencie_id: L1, status: "active", source: "personal_link", created_at: "2026-01-01T00:00:00Z" } as (typeof state.accountLinks)[number]);
  });

  const teamsOf = async (as = "admin") => json<{ teams: TeamOption[] }>(await polls("/teams", { as }));

  it("équipe active : targeted 2 (l'inactif ne compte pas), reachable 1 ; vide et inactive : absentes ; triées par nom", async () => {
    const { teams } = await teamsOf();
    expect(teams.find((t) => t.id === X1)).toEqual({ id: X1, name: "U17 1 (F)", category: "U17", sexe: "F", targeted: 2, reachable: 1 });
    expect(teams.map((t) => t.id)).not.toContain(X2);
    expect(teams.map((t) => t.id)).not.toContain(X3);
    expect(teams.map((t) => t.id)).not.toContain(TB); // autre club
    expect(teams.map((t) => t.name)).toEqual([...teams.map((t) => t.name)].sort((a, b) => a.localeCompare(b, "fr")));
    expect(teams.find((t) => t.id === T15)).toMatchObject({ targeted: 1, reachable: 1 });
  });

  it("le même calcul que l'audience « équipes » de l'envoi", async () => {
    const preview = await json<{ targeted: number; reachable: number }>(await polls("/audience-preview", { method: "POST", body: { audience: { type: "teams", teamIds: [X1] } } }));
    expect(preview).toMatchObject({ targeted: 2, reachable: 1 });
  });

  it("rôles : correspondant_club 200 ; coach, joueur et parent 403 POLL_MANAGER_REQUIRED ; autre club 404", async () => {
    expect((await polls("/teams", { as: "corr" })).status).toBe(200);
    for (const who of ["coach", "joueur", "parent"]) {
      const res = await polls("/teams", { as: who });
      expect([who, res.status, await errorCode(res)]).toEqual([who, 403, "POLL_MANAGER_REQUIRED"]);
    }
    expect((await polls("/teams", { as: "adminb" })).status).toBe(404);
  });

  it("sentinelles : ni e-mail, ni téléphone, ni numéro de licence, ni date de naissance", async () => {
    const text = await (await polls("/teams")).text();
    for (const sentinel of SENTINELS) expect(text).not.toContain(sentinel);
  });
});

describe("titre du sondage", () => {
  const rejected = async (over: Record<string, unknown>) => {
    const res = await polls("", { method: "POST", body: draftBody(over) });
    expect(res.status).toBe(400);
    return res;
  };

  it("création sans titre, vide ou de 81 caractères : 400, rien d'écrit", async () => {
    const { title: _title, ...withoutTitle } = draftBody();
    const missing = await polls("", { method: "POST", body: withoutTitle });
    expect(missing.status).toBe(400);
    expect(JSON.stringify(await missing.json())).toContain("Donne un titre au sondage.");
    await rejected({ title: "" });
    await rejected({ title: "   " });
    expect(JSON.stringify(await (await rejected({ title: "x".repeat(81) })).json())).toContain("Le titre fait 80 caractères au plus.");
    expect(state.clubPolls).toHaveLength(0);
  });

  it("80 caractères passent ; les espaces autour sont retirés", async () => {
    expect((await createPoll({ title: "x".repeat(80) })).title).toBe("x".repeat(80));
    const trimmed = await createPoll({ title: "   Tournoi de Noël \t" });
    expect(trimmed.title).toBe("Tournoi de Noël");
    expect(state.clubPolls.at(-1)?.title).toBe("Tournoi de Noël");
  });

  it("un brouillon se modifie sans titre (facultatif) ; un titre fourni est validé et enregistré", async () => {
    const poll = await createPoll();
    const same = await json<PollDto>(await polls(`/${poll.id}`, { method: "PATCH", body: { question: "Autre ?" } }));
    expect(same.title).toBe("Repas du club");
    const renamed = await json<PollDto>(await polls(`/${poll.id}`, { method: "PATCH", body: { title: "  Nouveau titre " } }));
    expect(renamed.title).toBe("Nouveau titre");
    expect((await polls(`/${poll.id}`, { method: "PATCH", body: { title: "" } })).status).toBe(400);
    expect((await polls(`/${poll.id}`, { method: "PATCH", body: { title: "x".repeat(81) } })).status).toBe(400);
  });

  it("envoi d'un brouillon sans titre : 400 POLL_TITLE_REQUIRED, il reste un brouillon", async () => {
    const poll = await createPoll();
    state.clubPolls.find((p) => p.id === poll.id)!.title = null;
    const res = await polls(`/${poll.id}/send`, { method: "POST" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error).toMatchObject({ code: "POLL_TITLE_REQUIRED", message: "Donne un titre au sondage avant de l'envoyer." });
    expect(state.clubPolls.find((p) => p.id === poll.id)?.status).toBe("draft");
    expect(notifyMock).not.toHaveBeenCalled();
    // Une fois le titre donné, l'envoi passe.
    await polls(`/${poll.id}`, { method: "PATCH", body: { title: "Repas" } });
    expect((await polls(`/${poll.id}/send`, { method: "POST" })).status).toBe(200);
  });

  it("le titre est dans le sondage, la liste, les résultats et le CSV", async () => {
    const sent = await sentPoll({ title: "Tournoi de Noël" });
    expect(sent.title).toBe("Tournoi de Noël");
    expect((await json<PollDto>(await polls(`/${sent.id}`))).title).toBe("Tournoi de Noël");
    expect((await json<{ polls: PollDto[] }>(await polls(""))).polls[0]?.title).toBe("Tournoi de Noël");
    expect((await json<PollResultsDto>(await polls(`/${sent.id}/results`))).title).toBe("Tournoi de Noël");
    const csv = await (await polls(`/${sent.id}/export.csv`)).text();
    expect(csv).toContain("Équipe,Titre,Joignable");
    expect(csv).toContain(",Tournoi de Noël,Oui,");
  });

  it("un ancien sondage sans titre (null) reste lisible partout, cellule CSV vide", async () => {
    const sent = await sentPoll();
    state.clubPolls.find((p) => p.id === sent.id)!.title = null;
    expect((await json<PollDto>(await polls(`/${sent.id}`))).title).toBeNull();
    expect((await json<{ polls: PollDto[] }>(await polls(""))).polls[0]?.title).toBeNull();
    expect((await json<PollResultsDto>(await polls(`/${sent.id}/results`))).title).toBeNull();
    expect((await polls(`/${sent.id}/recipients`)).status).toBe(200);
    const csv = await (await polls(`/${sent.id}/export.csv`)).text();
    expect(csv).toContain("Ana,Martin,U15,U15 1 (F),,Oui,");
    // Il se clôt et se relance comme avant.
    expect((await polls(`/${sent.id}/close`, { method: "POST" })).status).toBe(200);
  });

  it("sentinelle : ni la question ni le titre ne sont dans une notification", async () => {
    const sent = await sentPoll({ title: "TITRE-SENTINELLE", question: "QUESTION-SENTINELLE ?" });
    answer(sent.id, ANA, { option_ids: [] });
    await polls(`/${sent.id}/remind`, { method: "POST", body: {} });
    expect(notifyMock).toHaveBeenCalled();
    const sent_ = JSON.stringify(notifyMock.mock.calls);
    expect(sent_).not.toContain("TITRE-SENTINELLE");
    expect(sent_).not.toContain("QUESTION-SENTINELLE");
  });
});

describe("réouverture d'un sondage clos", () => {
  const reopen = (id: string, body?: unknown, as = "admin") => polls(`/${id}/reopen`, { method: "POST", body, as });
  const row = (id: string) => state.clubPolls.find((p) => p.id === id)!;
  const codeAndMessage = async (res: Response) => ((await res.json()) as { error: { code: string; message: string } }).error;
  const kinds = () => notifyMock.mock.calls.map((c) => (c as unknown as [unknown, { kind: string }])[1].kind);
  const reopenedCalls = () => notifyMock.mock.calls.map((c) => (c as unknown as [unknown, { kind: string; dedupeKey: string; licencieIds: string[]; title: string; body: string }])[1]).filter((n) => n.kind === "POLL_REOPENED");
  /** Envoyé, puis clos à la main : la date de fin reste dans le futur. */
  async function closedPoll(over: Record<string, unknown> = {}): Promise<PollDto> {
    const sent = await sentPoll(over);
    expect((await polls(`/${sent.id}/close`, { method: "POST" })).status).toBe(200);
    notifyMock.mockClear();
    return sent;
  }
  /** Envoyé, puis échu : la date de fin est passée, le statut reste `sent`. */
  async function expiredPoll(): Promise<PollDto> {
    const sent = await sentPoll();
    row(sent.id).closes_at = inDays(-1);
    notifyMock.mockClear();
    return sent;
  }

  it("clos, date de fin encore future, sans closesAt : ouvert, date gardée, closed_at effacé", async () => {
    const sent = await closedPoll();
    const res = await reopen(sent.id);
    expect(res.status).toBe(200);
    const poll = await json<PollDto>(res);
    expect(poll).toMatchObject({ id: sent.id, status: "sent", open: true, closedAt: null, closesAt: sent.closesAt });
    expect(row(sent.id)).toMatchObject({ status: "sent", closed_at: null, closes_at: sent.closesAt });
  });

  it("échu : sans closesAt, 400 POLL_CLOSES_AT_REQUIRED ; avec une date future, ouvert", async () => {
    const sent = await expiredPoll();
    const expiredAt = row(sent.id).closes_at;
    const refused = await reopen(sent.id);
    expect(refused.status).toBe(400);
    expect(await codeAndMessage(refused)).toEqual({ code: "POLL_CLOSES_AT_REQUIRED", message: "La date de fin est passée : choisis une nouvelle date pour rouvrir le sondage." });
    expect(row(sent.id)).toMatchObject({ status: "sent", closes_at: expiredAt });
    const later = inDays(3);
    const res = await reopen(sent.id, { closesAt: later });
    expect(res.status).toBe(200);
    expect(await json<PollDto>(res)).toMatchObject({ open: true, status: "sent", closesAt: later });
  });

  it("clos avec une nouvelle date : la date est remplacée", async () => {
    const sent = await closedPoll();
    const later = inDays(20);
    expect((await json<PollDto>(await reopen(sent.id, { closesAt: later }))).closesAt).toBe(later);
  });

  it("closesAt passé ou invalide : 400, rien ne change", async () => {
    const sent = await closedPoll();
    const past = await reopen(sent.id, { closesAt: inDays(-1) });
    expect(past.status).toBe(400);
    expect(await errorCode(past)).toBe("CLOSES_AT_PAST");
    expect((await reopen(sent.id, { closesAt: "demain" })).status).toBe(400);
    expect(row(sent.id).status).toBe("closed");
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("brouillon : 409 POLL_NOT_SENT ; déjà ouvert : 409 POLL_ALREADY_OPEN", async () => {
    const draft = await createPoll();
    const notSent = await reopen(draft.id);
    expect([notSent.status, await errorCode(notSent)]).toEqual([409, "POLL_NOT_SENT"]);
    const sent = await sentPoll();
    const already = await reopen(sent.id);
    expect([already.status, await errorCode(already)]).toEqual([409, "POLL_ALREADY_OPEN"]);
    expect(row(draft.id).status).toBe("draft");
  });

  it("sondage inconnu ou d'un autre club : 404 ; correspondant_club : autorisé", async () => {
    expect((await reopen("aaaaaaaa-9999-4999-8999-000000000009")).status).toBe(404);
    const sent = await closedPoll();
    expect((await reopen(sent.id, undefined, "adminb")).status).toBe(404);
    expect((await reopen(sent.id, undefined, "corr")).status).toBe(200);
  });

  it("destinataires, réponses, effectifs figés et relances ne changent pas ; on peut de nouveau répondre", async () => {
    const sent = await sentPoll();
    answer(sent.id, ANA, { option_ids: sent.options.map((o) => o.id).slice(0, 1) });
    expect((await polls(`/${sent.id}/remind`, { method: "POST", body: {} })).status).toBe(200);
    await polls(`/${sent.id}/close`, { method: "POST" });
    const snapshot = () => JSON.stringify({ recipients: state.clubPollRecipients, responses: state.clubPollResponses, reminders: state.responseReminders, counts: [row(sent.id).targeted_count, row(sent.id).reachable_count, row(sent.id).sent_at] });
    const before = snapshot();
    const resultsBefore = await json<PollResultsDto>(await polls(`/${sent.id}/results`));
    expect(resultsBefore.open).toBe(false);
    expect((await reopen(sent.id)).status).toBe(200);
    expect(snapshot()).toBe(before);
    const resultsAfter = await json<PollResultsDto>(await polls(`/${sent.id}/results`));
    expect(resultsAfter).toEqual({ ...resultsBefore, open: true, status: "sent" });
  });

  it("notifie POLL_REOPENED aux seuls joignables sans réponse ; texte du club, lien du sondage, jamais la question ni le titre", async () => {
    const sent = await sentPoll({ title: "TITRE-SENTINELLE", question: "QUESTION-SENTINELLE ?" });
    const reachableIds = state.clubPollRecipients.filter((r) => r.poll_id === sent.id && r.reachable).map((r) => r.licencie_id as string);
    expect(reachableIds).toContain(ANA);
    answer(sent.id, ANA, { option_ids: sent.options.map((o) => o.id).slice(0, 1) });
    await polls(`/${sent.id}/close`, { method: "POST" });
    notifyMock.mockClear();
    expect((await reopen(sent.id)).status).toBe(200);
    expect(reopenedCalls()).toHaveLength(1);
    const [note] = reopenedCalls();
    expect(note).toMatchObject({ title: "Sondage rouvert", body: "Le club a rouvert un sondage, réponds dans l'app." });
    expect([...note!.licencieIds].sort()).toEqual(reachableIds.filter((id) => id !== ANA).sort());
    expect(note!.dedupeKey).toMatch(new RegExp(`^poll:${sent.id}:reopen:\\d+$`));
    const path = (notifyMock.mock.calls[0] as unknown as [unknown, { path: (slug: string) => string }])[1].path("club-a");
    expect(path).toBe(`/public/club-a/sondages/${sent.id}`);
    expect(JSON.stringify(notifyMock.mock.calls)).not.toMatch(/SENTINELLE/);
  });

  it("ce n'est pas une relance : rien dans response_reminders, le quota (used) ne bouge pas", async () => {
    const sent = await sentPoll();
    await polls(`/${sent.id}/remind`, { method: "POST", body: {} });
    const used = async () => (await json<PollResultsDto>(await polls(`/${sent.id}/results`))).reminders;
    const before = await used();
    expect(before.used).toBe(1);
    const rowsBefore = state.responseReminders.length;
    await polls(`/${sent.id}/close`, { method: "POST" });
    expect((await reopen(sent.id)).status).toBe(200);
    expect(state.responseReminders).toHaveLength(rowsBefore);
    expect((await used()).used).toBe(1);
  });

  it("une deuxième réouverture notifie de nouveau, avec une autre dedupeKey", async () => {
    const sent = await sentPoll();
    await polls(`/${sent.id}/close`, { method: "POST" });
    notifyMock.mockClear();
    expect((await reopen(sent.id)).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await polls(`/${sent.id}/close`, { method: "POST" });
    expect((await reopen(sent.id)).status).toBe(200);
    const keys = reopenedCalls().map((n) => n.dedupeKey);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
  });

  it("personne à prévenir (tous ont répondu) : rouvert, aucune notification", async () => {
    const sent = await sentPoll();
    for (const r of state.clubPollRecipients.filter((x) => x.poll_id === sent.id && x.reachable)) answer(sent.id, r.licencie_id as string, { option_ids: sent.options.map((o) => o.id).slice(0, 1) });
    await polls(`/${sent.id}/close`, { method: "POST" });
    notifyMock.mockClear();
    expect((await reopen(sent.id)).status).toBe(200);
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("sentinelle : deux réouvertures lancées avec la MÊME lecture périmée du sondage, la seconde est refusée (mise à jour conditionnelle)", async () => {
    const { reopenPoll } = await import("./service.js");
    const core = () => ({ db: buildFakeClubSupabase(state), clubId: CLUB_A.id });
    for (const make of [closedPoll, expiredPoll]) {
      const sent = await make();
      const stale = { ...row(sent.id) } as unknown as Parameters<typeof reopenPoll>[1];
      const closesAt = inDays(6);
      await reopenPoll(core(), stale, closesAt, new Date());
      await expect(reopenPoll(core(), stale, closesAt, new Date())).rejects.toMatchObject({ status: 409, code: "POLL_ALREADY_OPEN" });
      expect(reopenedCalls().length).toBeGreaterThanOrEqual(1);
    }
  });

  it("sentinelle : deux réouvertures simultanées d'un sondage clos, une seule réussit (409 POLL_ALREADY_OPEN)", async () => {
    const sent = await closedPoll();
    const results = await Promise.all([reopen(sent.id), reopen(sent.id)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const loser = results.find((r) => r.status === 409)!;
    expect(await errorCode(loser)).toBe("POLL_ALREADY_OPEN");
    expect(reopenedCalls()).toHaveLength(1);
  });

  it("sentinelle : deux réouvertures simultanées d'un sondage échu, une seule réussit", async () => {
    const sent = await expiredPoll();
    const closesAt = inDays(4);
    const results = await Promise.all([reopen(sent.id, { closesAt }), reopen(sent.id, { closesAt })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(reopenedCalls()).toHaveLength(1);
  });

  it("sentinelle : aucun texte de notification d'un sondage ne contient la question ni le titre", async () => {
    const sent = await sentPoll({ title: "TITRE-SENTINELLE", question: "QUESTION-SENTINELLE ?", details: "DETAIL-SENTINELLE" });
    await polls(`/${sent.id}/remind`, { method: "POST", body: { message: "MESSAGE-SENTINELLE" } });
    await polls(`/${sent.id}/close`, { method: "POST" });
    await reopen(sent.id);
    expect(kinds()).toEqual(expect.arrayContaining(["POLL_NEW", "POLL_REMINDER", "POLL_REOPENED"]));
    const texts = JSON.stringify(notifyMock.mock.calls.map((c) => { const n = (c as unknown as [unknown, { title: string; body: string }])[1]; return [n.title, n.body]; }));
    expect(texts).not.toMatch(/SENTINELLE/);
  });
});

describe("groupes d'audience Staff et Coachs", () => {
  // Ana : coach (équipe U15). Ben : admin. Cléo : coach (équipe U11) et dans la catégorie U11.
  // Eva : coordinatrice ET coach (Seniors). Fay : `public_coach` sans équipe coachée. Dan : U11 simple joueur.
  beforeEach(() => {
    const set = (id: string, patch: Record<string, unknown>) => Object.assign(state.licencies.find((l) => l.id === id)!, patch);
    set(ANA, { public_coach: true, coached_team_ids: [T15] });
    set(BEN, { public_admin: true });
    set(CLEO, { public_coach: true, coached_team_ids: [T11] });
    set(EVA, { public_coordinator: true, public_coach: true, coached_team_ids: [TSE] });
    set(FAY, { public_coach: true, coached_team_ids: [] });
  });
  const preview = async (audience: Record<string, unknown>) => json<{ targeted: number }>(await polls("/audience-preview", { method: "POST", body: { audience } }));
  const targetedIds = async (audience: Record<string, unknown>) => {
    const poll = await sentPoll({ audience });
    return state.clubPollRecipients.filter((r) => r.poll_id === poll.id).map((r) => r.licencie_id as string);
  };

  describe("validation", () => {
    const bad = async (audience: Record<string, unknown>) => {
      const res = await polls("", { method: "POST", body: draftBody({ audience }) });
      expect(res.status).toBe(400);
      return errorCode(res);
    };
    it("groups refusé avec all, teams et staff", async () => {
      expect(await bad({ type: "all", groups: ["coaches"] })).toBe("AUDIENCE_INVALID");
      expect(await bad({ type: "teams", teamIds: [T11], groups: ["staff"] })).toBe("AUDIENCE_INVALID");
      expect(await bad({ type: "staff", groups: ["staff"] })).toBe("AUDIENCE_INVALID");
      expect((await polls("/audience-preview", { method: "POST", body: { audience: { type: "all", groups: ["staff"] } } })).status).toBe(400);
    });
    it("categories sans catégorie ni groupe : AUDIENCE_EMPTY, avec le message attendu", async () => {
      expect(await bad({ type: "categories" })).toBe("AUDIENCE_EMPTY");
      expect(await bad({ type: "categories", categories: [], groups: [] })).toBe("AUDIENCE_EMPTY");
      const res = await polls("", { method: "POST", body: draftBody({ audience: { type: "categories", groups: [] } }) });
      expect((await json<{ error: { message: string } }>(res)).error.message).toBe("Choisis au moins une catégorie ou un groupe.");
    });
    it("groupe inconnu et doublon (refusé, pas dédoublonné) : 400", async () => {
      await bad({ type: "categories", groups: ["admins"] });
      await bad({ type: "categories", groups: ["staff", "staff"] });
      await bad({ type: "categories", groups: ["staff", "coaches", "staff"] });
    });
    it("un groupe seul suffit ; l'ancien type staff reste accepté", async () => {
      expect((await polls("", { method: "POST", body: draftBody({ audience: { type: "categories", groups: ["coaches"] } }) })).status).toBe(201);
      expect((await polls("", { method: "POST", body: draftBody({ audience: { type: "staff" } }) })).status).toBe(201);
    });
  });

  describe("calcul", () => {
    it("Coachs seuls : les licenciés qui coachent une équipe (pas Fay)", async () => {
      expect([...(await targetedIds({ type: "categories", groups: ["coaches"] }))].sort()).toEqual([ANA, CLEO, EVA].sort());
    });
    it("Staff seul : admins et coordinateurs, sans coach", async () => {
      expect([...(await targetedIds({ type: "categories", groups: ["staff"] }))].sort()).toEqual([BEN, EVA].sort());
      expect((await targetedIds({ type: "categories", groups: ["staff"] })).includes(ANA)).toBe(false);
    });
    it("Coachs + U11 : Cléo, coach et U11, n'est comptée qu'une fois", async () => {
      const ids = await targetedIds({ type: "categories", categories: ["U11"], groups: ["coaches"] });
      expect([...ids].sort()).toEqual([ANA, CLEO, DAN, EVA].sort());
      expect(new Set(ids).size).toBe(ids.length);
    });
    it("Staff + Coachs : Eva (coordinatrice et coach) une seule fois ; Fay absente", async () => {
      const ids = await targetedIds({ type: "categories", groups: ["staff", "coaches"] });
      expect(ids.filter((i) => i === EVA)).toHaveLength(1);
      expect([...ids].sort()).toEqual([ANA, BEN, CLEO, EVA].sort());
    });
    it("`public_coach` sans équipe coachée : hors du groupe Coachs", async () => {
      expect((await targetedIds({ type: "categories", groups: ["coaches"] })).includes(FAY)).toBe(false);
    });
    it("catégories seules et « Sans catégorie » : règle inchangée, groupes à part", async () => {
      expect((await preview({ type: "categories", categories: [null] })).targeted).toBe(1);
      expect((await preview({ type: "categories", categories: [null], groups: ["staff"] })).targeted).toBe(2);
    });
    it("la catégorie figée du destinataire reste sa catégorie d'âge", async () => {
      const poll = await sentPoll({ audience: { type: "categories", groups: ["coaches"] } });
      const rec = state.clubPollRecipients.filter((r) => r.poll_id === poll.id);
      expect(rec.find((r) => r.licencie_id === ANA)!.category).toBe("U15");
      expect(rec.find((r) => r.licencie_id === CLEO)!.category).toBe("U11");
    });
    it("l'ancien type staff vise toujours admins, coordinateurs ET coachs (Fay comprise)", async () => {
      expect([...(await targetedIds({ type: "staff" }))].sort()).toEqual([ANA, BEN, CLEO, EVA, FAY].sort());
    });
  });

  describe("lecture", () => {
    it("PollDto.audience.groups présent, trié comme envoyé, vide pour un ancien sondage ou sans groups", async () => {
      const withGroups = await createPoll({ audience: { type: "categories", categories: ["U11"], groups: ["coaches", "staff"] } });
      expect(withGroups.audience).toEqual({ type: "categories", categories: ["U11"], teamIds: [], groups: ["coaches", "staff"] });
      const legacy = await createPoll({ audience: { type: "categories", categories: ["U11"] } });
      expect(legacy.audience.groups).toEqual([]);
      // Ligne écrite avant la migration : la colonne n'existe pas.
      delete (state.clubPolls.find((r) => r.id === legacy.id) as Record<string, unknown>).audience_groups;
      expect((await json<PollDto>(await polls(`/${legacy.id}`))).audience.groups).toEqual([]);
      expect((await createPoll({ audience: { type: "all" } })).audience.groups).toEqual([]);
    });
    it("PATCH : passer à un autre type vide les groupes", async () => {
      const poll = await createPoll({ audience: { type: "categories", groups: ["staff"] } });
      const patched = await json<PollDto>(await polls(`/${poll.id}`, { method: "PATCH", body: { audience: { type: "all" } } }));
      expect(patched.audience.groups).toEqual([]);
      const back = await json<PollDto>(await polls(`/${poll.id}`, { method: "PATCH", body: { audience: { type: "categories", groups: ["coaches"] } } }));
      expect(back.audience.groups).toEqual(["coaches"]);
    });
    it("categories renvoie toujours les deux groupes avec leurs effectifs", async () => {
      const res = await json<{ groups: unknown }>(await polls("/categories"));
      expect(res.groups).toEqual([
        { group: "staff", label: "Staff", count: 2 },
        { group: "coaches", label: "Coachs", count: 3 },
      ]);
      state.licencies.forEach((l) => Object.assign(l, { public_admin: false, public_coordinator: false, public_coach: false }));
      expect((await json<{ groups: unknown }>(await polls("/categories"))).groups).toEqual([
        { group: "staff", label: "Staff", count: 0 },
        { group: "coaches", label: "Coachs", count: 0 },
      ]);
    });
    it("audience-preview : compteurs dédoublonnés", async () => {
      expect((await preview({ type: "categories", categories: ["U11"], groups: ["coaches"] })).targeted).toBe(4);
      expect((await preview({ type: "categories", groups: ["staff", "coaches"] })).targeted).toBe(4);
      expect((await preview({ type: "categories", groups: ["coaches"] })).targeted).toBe(3);
    });
  });

  it("compatibilité : une création sans `groups` (corps du web actuel) fonctionne comme avant", async () => {
    const poll = await createPoll({ audience: { type: "categories", categories: ["U11", null] } });
    expect(poll.audience).toMatchObject({ type: "categories", categories: ["U11", null] });
    expect((await preview({ type: "categories", categories: ["U11"] })).targeted).toBe(2);
  });
});
