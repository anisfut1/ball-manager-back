import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";
import { formatTeamNameWithGender } from "../../util/team-name.js";
import { resetRateLimits } from "../../security/rate-limit.js";
import type { ActionCenterDto } from "../../contracts/trainings.js";
import type { ClubPollAction, PollPublicDetailDto } from "../../contracts/polls.js";

/** Sondages côté licencié : accueil « À faire », détail, réponse. Données fictives. */
let state: FakeClubSupabaseState;
const users: Record<string, string> = { parent: "parent@example.test", cleo: "cleo@example.test", solo: "solo@example.test", mixte: "mixte@example.test", autre: "autre@example.test", admin: "admin@example.test" };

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
const U15F = "11111111-1111-4111-8111-000000000015";
const U13M = "11111111-1111-4111-8111-000000000013";

const K1 = "66666666-6666-4666-8666-000000000001"; // enfant du compte « parent »
const K2 = "66666666-6666-4666-8666-000000000002"; // autre enfant du compte « parent »
const SOLO = "66666666-6666-4666-8666-000000000003"; // compte « solo », jamais destinataire
const OTHER = "66666666-6666-4666-8666-000000000004"; // autre destinataire, ne doit jamais fuiter
const CLEO = "66666666-6666-4666-8666-000000000005"; // lien `request` seulement
const LINKY = "66666666-6666-4666-8666-000000000006"; // lien personnel dans le corps
const ZOE = "66666666-6666-4666-8666-0000000000bb"; // autre club

const LINKY_TOKEN = "lien-personnel-linky-0123456789";
const SENTINEL_TEXT = "TEXTE-SENTINELLE";
const SENTINELS = ["Sentinelle-Fuite", "fuite@example.test", SENTINEL_TEXT];

function lic(id: string, firstName: string, extra: Partial<FakeLicencieRow> & Record<string, unknown> = {}): FakeLicencieRow {
  return { id, club_id: CLUB_A.id, first_name: firstName, last_name: "Martin", license_number: null, birth_date: null, email: null, phone: null, photo_url: null, active: true, team_id: null, ...extra } as FakeLicencieRow;
}

const NOW = new Date("2026-10-05T08:00:00.000Z");
const inDays = (n: number) => new Date(NOW.getTime() + n * 86_400_000).toISOString();
const json = async <T>(res: Response) => (await res.json()) as T;

const send = (path: string, body: unknown, headers: Record<string, string> = {}, clubSlug = "club-a") =>
  app.request(`/v1/public/clubs/${clubSlug}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const asUser = (user: string) => ({ authorization: `Bearer jwt-${user}` });
const as = (...ids: string[]) => ids.map((id) => `as:${id}`);

const homeOf = async (user: string, ids: string[]): Promise<ActionCenterDto> => {
  const res = await send("/team-life/action-center", { tokens: as(...ids) }, asUser(user));
  expect(res.status).toBe(200);
  return json<ActionCenterDto>(res);
};
const pollActions = (home: ActionCenterDto): ClubPollAction[] => home.actions.filter((a): a is ClubPollAction => a.type === "CLUB_POLL");

let seq = 0;
interface Seed {
  status?: "draft" | "sent" | "closed";
  closesInDays?: number;
  answerType?: "single" | "multiple" | "text";
  visibility?: "staff" | "respondents";
  recipients?: string[];
  unreachable?: string[];
  scope?: "club" | "team";
  teamIds?: string[];
  clubId?: string;
}
function seedPoll(seed: Seed = {}): { id: string; optionIds: string[] } {
  seq += 1;
  const id = `99999999-9999-4999-8999-${String(seq).padStart(12, "0")}`;
  const clubId = seed.clubId ?? CLUB_A.id;
  const answerType = seed.answerType ?? "single";
  state.clubPolls.push({
    id,
    club_id: clubId,
    scope: seed.scope ?? "club",
    question: "Quel jour pour le repas ?",
    details: "Précisions",
    answer_type: answerType,
    audience_type: "all",
    audience_categories: [],
    audience_no_category: false,
    audience_team_ids: seed.teamIds ?? [],
    status: seed.status ?? "sent",
    results_visibility: seed.visibility ?? "staff",
    auto_remind: true,
    closes_at: inDays(seed.closesInDays ?? 10),
    sent_at: seed.status === "draft" ? null : inDays(-1),
    closed_at: null,
    created_at: inDays(-2),
    updated_at: inDays(-2),
  });
  const optionIds = answerType === "text" ? [] : ["Vendredi", "Samedi", "Dimanche"].map((label, i) => `88888888-8888-4888-8888-${String(seq * 10 + i).padStart(12, "0")}`);
  optionIds.forEach((optionId, i) => state.clubPollOptions.push({ id: optionId, poll_id: id, club_id: clubId, position: i, label: ["Vendredi", "Samedi", "Dimanche"][i] }));
  for (const licencieId of seed.recipients ?? [K1, K2]) {
    state.clubPollRecipients.push({ poll_id: id, club_id: clubId, licencie_id: licencieId, category: null, team_id: null, reachable: !(seed.unreachable ?? []).includes(licencieId) });
  }
  return { id, optionIds };
}
function seedResponse(pollId: string, licencieId: string, fields: { option_ids?: string[]; text_answer?: string } = {}, extra: Record<string, unknown> = {}) {
  state.clubPollResponses.push({ poll_id: pollId, club_id: CLUB_A.id, licencie_id: licencieId, option_ids: fields.text_answer ? null : (fields.option_ids ?? []), text_answer: fields.text_answer ?? null, answered_by_user_id: null, answered_via: "device", answered_at: inDays(-1), updated_at: inDays(-1), ...extra });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  resetRateLimits();
  seq = 0;
  const link = (user: string, licencieId: string, source: string) => ({ id: `${user}-${licencieId}`, club_id: CLUB_A.id, user_id: user, licencie_id: licencieId, status: "active", source, created_at: "2026-01-01T00:00:00Z" });
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB_A }, { ...CLUB_B }],
    teams: [
      { id: U15F, club_id: CLUB_A.id, name: "U15", category: "U15", sexe: "F", numero_equipe: "1", active: true },
      { id: U13M, club_id: CLUB_A.id, name: "U13", category: "U13", sexe: "M", numero_equipe: "1", active: true },
    ],
    licencies: [
      lic(K1, "Kid1", { team_id: U15F }),
      lic(K2, "Kid2", { team_id: U15F }),
      lic(SOLO, "Solo"),
      lic(OTHER, "Sentinelle-Fuite", { email: "fuite@example.test" }),
      lic(CLEO, "Cléo"),
      lic(LINKY, "Linky"),
      { ...lic(ZOE, "Zoé"), club_id: CLUB_B.id } as FakeLicencieRow,
    ],
    accountLinks: [link("parent", K1, "personal_link"), link("parent", K2, "personal_link"), link("solo", SOLO, "personal_link"), link("cleo", CLEO, "request"), link("mixte", K1, "personal_link")],
    publicTokens: [{ id: "tok-linky", club_id: CLUB_A.id, licencie_id: LINKY, token_hash: hashPublicToken(LINKY_TOKEN), email: null, created_at: "2026-01-01T00:00:00Z", revoked_at: null, revoked_by: null }],
  } as Partial<FakeClubSupabaseState>);
});

afterEach(() => vi.useRealTimers());

describe("accueil : action CLUB_POLL", () => {
  it("un sondage ouvert apparaît une seule fois avec deux enfants suivis", async () => {
    const { id } = seedPoll();
    const actions = pollActions(await homeOf("parent", [K1, K2]));
    expect(actions).toHaveLength(1);
    expect(actions[0]!.poll).toMatchObject({ id, scope: "club", question: "Quel jour pour le repas ?", details: "Précisions", answerType: "single", teamName: null });
    expect(actions[0]!.poll.options.map((o) => o.label)).toEqual(["Vendredi", "Samedi", "Dimanche"]);
    expect(actions[0]!.people).toEqual([
      { licencieId: K1, firstName: "Kid1", currentResponse: null, reminded: false },
      { licencieId: K2, firstName: "Kid2", currentResponse: null, reminded: false },
    ]);
  });

  it("un destinataire non joignable à l'envoi voit quand même le sondage", async () => {
    seedPoll({ unreachable: [K1] });
    expect(pollActions(await homeOf("parent", [K1, K2]))[0]!.people).toHaveLength(2);
  });

  it("disparaît après closes_at et après la clôture ; un brouillon est absent", async () => {
    seedPoll({ closesInDays: -1 });
    seedPoll({ status: "closed" });
    seedPoll({ status: "draft" });
    expect(pollActions(await homeOf("parent", [K1, K2]))).toEqual([]);
  });

  it("ouvert puis clos : l'action disparaît quand le temps passe", async () => {
    seedPoll({ closesInDays: 1 });
    expect(pollActions(await homeOf("parent", [K1, K2]))).toHaveLength(1);
    vi.setSystemTime(new Date(NOW.getTime() + 2 * 86_400_000));
    expect(pollActions(await homeOf("parent", [K1, K2]))).toEqual([]);
  });

  it("aucune personne suivie destinataire : pas d'action ; seule la personne destinataire est listée", async () => {
    seedPoll({ recipients: [OTHER] });
    expect(pollActions(await homeOf("parent", [K1, K2]))).toEqual([]);
    seedPoll({ recipients: [K2, OTHER] });
    const actions = pollActions(await homeOf("parent", [K1, K2]));
    expect(actions).toHaveLength(1);
    expect(actions[0]!.people.map((p) => p.licencieId)).toEqual([K2]);
  });

  it("sondage d'un autre club : jamais visible", async () => {
    seedPoll({ clubId: CLUB_B.id, recipients: [ZOE] });
    expect(pollActions(await homeOf("parent", [K1, K2]))).toEqual([]);
  });

  it("lien de compte `request` : aucune personne, donc aucune action", async () => {
    seedPoll({ recipients: [CLEO] });
    const home = await homeOf("cleo", [CLEO]);
    expect(home.people).toEqual([]);
    expect(pollActions(home)).toEqual([]);
  });

  it("lien personnel dans le corps : l'action apparaît", async () => {
    seedPoll({ recipients: [LINKY] });
    const res = await send("/team-life/action-center", { tokens: [LINKY_TOKEN] });
    expect(pollActions(await json<ActionCenterDto>(res))).toHaveLength(1);
  });

  it("rang 0 tant qu'un enfant n'a pas répondu, 3 quand les deux ont répondu ; chronologique à rang égal", async () => {
    const late = seedPoll({ closesInDays: 9 });
    const soon = seedPoll({ closesInDays: 3 });
    const done = seedPoll({ closesInDays: 1 });
    seedResponse(done.id, K1, { option_ids: [done.optionIds[0]!] });
    seedResponse(done.id, K2, { option_ids: [done.optionIds[0]!] });
    seedResponse(soon.id, K1, { option_ids: [soon.optionIds[0]!] }); // K2 n'a pas répondu : rang 0
    const order = pollActions(await homeOf("parent", [K1, K2])).map((a) => a.poll.id);
    expect(order).toEqual([soon.id, late.id, done.id]);
  });

  it("les actions existantes gardent leur ordre relatif (séance à répondre avant un sondage plus tardif, après un sondage plus proche)", async () => {
    state.trainingOccurrences = [{ id: "t1", club_id: CLUB_A.id, team_id: U15F, series_id: null, series_date: null, starts_at: inDays(2), ends_at: inDays(2), club_venue_id: null, location_label: "Gymnase", status: "scheduled", cancel_reason: null, is_modified: false }];
    const before = seedPoll({ closesInDays: 1 });
    const after = seedPoll({ closesInDays: 6 });
    const done = seedPoll({ closesInDays: 0.5, recipients: [K1] });
    seedResponse(done.id, K1, { option_ids: [done.optionIds[0]!] });
    const types = (await homeOf("parent", [K1])).actions.map((a) => (a.type === "CLUB_POLL" ? `poll:${a.poll.id}` : a.type));
    expect(types.filter((t) => t === "TRAINING_RESPONSE")).toHaveLength(1);
    const order = types.filter((t) => t === "TRAINING_RESPONSE" || t.startsWith("poll:"));
    expect(order).toEqual([`poll:${before.id}`, "TRAINING_RESPONSE", `poll:${after.id}`, `poll:${done.id}`]);
  });

  it("reminded : vrai seulement sans réponse et avec une relance qui contient la personne", async () => {
    const { id, optionIds } = seedPoll();
    const reminder = (subjectType: string, subjectId: string, ids: string[]) => state.responseReminders.push({ id: `r-${state.responseReminders.length}`, club_id: CLUB_A.id, subject_type: subjectType, subject_id: subjectId, licencie_ids: ids, automatic: true, created_at: inDays(-1) });
    reminder("club_poll", id, [K1]);
    reminder("training", id, [K2]);
    reminder("club_poll", "99999999-9999-4999-8999-0000000000ff", [K2]);
    let people = pollActions(await homeOf("parent", [K1, K2]))[0]!.people;
    expect(people.map((p) => [p.licencieId, p.reminded])).toEqual([[K1, true], [K2, false]]);
    seedResponse(id, K1, { option_ids: [optionIds[0]!] });
    people = pollActions(await homeOf("parent", [K1, K2]))[0]!.people;
    expect(people[0]).toMatchObject({ licencieId: K1, reminded: false, currentResponse: { optionIds: [optionIds[0]!] } });
  });

  it("teamName : seulement pour un sondage d'équipe visant une seule équipe", async () => {
    seedPoll({ scope: "team", teamIds: [U15F] });
    seedPoll({ scope: "team", teamIds: [U15F, U13M] });
    seedPoll({ scope: "club", teamIds: [U15F] });
    const names = pollActions(await homeOf("parent", [K1, K2])).map((a) => a.poll.teamName);
    expect(names).toEqual([formatTeamNameWithGender("U15", "F"), null, null]);
  });

  it("aucune fuite : ni nom, ni e-mail, ni texte d'un autre destinataire", async () => {
    const { id } = seedPoll({ answerType: "text", recipients: [K1, OTHER] });
    seedResponse(id, OTHER, { text_answer: SENTINEL_TEXT });
    const res = await send("/team-life/action-center", { tokens: as(K1) }, asUser("parent"));
    const body = await res.text();
    for (const s of SENTINELS) expect(body).not.toContain(s);
    expect(pollActions(JSON.parse(body) as ActionCenterDto)[0]!.people).toHaveLength(1);
  });

  it("nombre de lectures fixe : pas de requête par sondage ni par personne", async () => {
    const count = async () => {
      const reads: string[] = [];
      const tracked = () => {
        const db = buildFakeClubSupabase(state);
        return { ...db, from: (t: string) => (reads.push(t), db.from(t)) };
      };
      const mod = await import("../../db/client.js");
      const spy = vi.spyOn(mod, "createServiceSupabaseClient").mockImplementation(tracked as never);
      await homeOf("parent", [K1, K2]);
      spy.mockRestore();
      return reads.filter((t) => t.startsWith("club_poll") || t === "response_reminders").length;
    };
    seedPoll();
    const one = await count();
    expect(one).toBeGreaterThan(0);
    for (let i = 0; i < 5; i += 1) seedPoll();
    expect(await count()).toBe(one);
  });
});

// ─── Détail ──────────────────────────────────────────────────────────────────

const detailOf = (pollId: string, tokens: string[], headers: Record<string, string> = {}) => send(`/polls/${pollId}`, { tokens }, headers);
const UNKNOWN_POLL = "99999999-9999-4999-8999-0000000000aa";

describe("détail d'un sondage", () => {
  it("personnes suivies et destinataires seulement, avec leur réponse ; ouvert ; résultats nuls pour `staff`", async () => {
    const { id, optionIds } = seedPoll({ recipients: [K1, K2, OTHER] });
    seedResponse(id, K1, { option_ids: [optionIds[1]!] }, { updated_at: "2026-10-04T10:00:00.000Z" });
    const res = await detailOf(id, as(K1, K2), asUser("parent"));
    expect(res.status).toBe(200);
    const body = await json<PollPublicDetailDto>(res);
    expect(body.open).toBe(true);
    expect(body.results).toBeNull();
    expect(body.poll).toMatchObject({ id, answerType: "single", closesAt: inDays(10), teamName: null });
    expect(Object.keys(body.poll).sort()).toEqual(["answerType", "closesAt", "details", "id", "options", "question", "scope", "teamName"]);
    expect(body.people).toEqual([
      { licencieId: K1, firstName: "Kid1", currentResponse: { optionIds: [optionIds[1]], textAnswer: null, updatedAt: "2026-10-04T10:00:00.000Z" }, reminded: false },
      { licencieId: K2, firstName: "Kid2", currentResponse: null, reminded: false },
    ]);
  });

  it("une personne suivie non destinataire n'est pas listée", async () => {
    const { id } = seedPoll({ recipients: [K2] });
    const body = await json<PollPublicDetailDto>(await detailOf(id, as(K1, K2), asUser("parent")));
    expect(body.people.map((p) => p.licencieId)).toEqual([K2]);
  });

  it("sondage clos : détail avec open = false", async () => {
    const { id } = seedPoll({ status: "closed" });
    expect((await json<PollPublicDetailDto>(await detailOf(id, as(K1), asUser("parent")))).open).toBe(false);
    const expired = seedPoll({ closesInDays: -1 });
    expect((await json<PollPublicDetailDto>(await detailOf(expired.id, as(K1), asUser("parent")))).open).toBe(false);
  });

  it("lien personnel dans le corps : accès", async () => {
    const { id } = seedPoll({ recipients: [LINKY] });
    const res = await detailOf(id, [LINKY_TOKEN]);
    expect(res.status).toBe(200);
    expect((await json<PollPublicDetailDto>(res)).people.map((p) => p.licencieId)).toEqual([LINKY]);
  });

  it("404 POLL_NOT_FOUND identique : inconnu, non destinataire, non suivi, autre club, brouillon, lien `request`, id invalide", async () => {
    const recipientsOther = seedPoll({ recipients: [OTHER] });
    const soloOnly = seedPoll({ recipients: [K1] });
    const otherClub = seedPoll({ clubId: CLUB_B.id, recipients: [ZOE] });
    const draft = seedPoll({ status: "draft", recipients: [] });
    const cleoPoll = seedPoll({ recipients: [CLEO] });
    const cases: [string, Response][] = [
      ["inconnu", await detailOf(UNKNOWN_POLL, as(K1), asUser("parent"))],
      ["id invalide", await detailOf("pas-un-uuid", as(K1), asUser("parent"))],
      ["destinataire = un autre", await detailOf(recipientsOther.id, as(K1, K2), asUser("parent"))],
      ["personne suivie non destinataire (compte solo)", await detailOf(soloOnly.id, as(SOLO), asUser("solo"))],
      ["licencié non suivi demandé par un compte", await detailOf(soloOnly.id, as(K1), asUser("solo"))],
      ["autre club", await detailOf(otherClub.id, as(K1), asUser("parent"))],
      ["brouillon", await detailOf(draft.id, as(K1), asUser("parent"))],
      ["lien request", await detailOf(cleoPoll.id, as(CLEO), asUser("cleo"))],
    ];
    const bodies: string[] = [];
    for (const [label, res] of cases) {
      expect(res.status, label).toBe(404);
      bodies.push(await res.text());
      expect(JSON.parse(bodies.at(-1)!).error.code, label).toBe("POLL_NOT_FOUND");
    }
    expect(new Set(bodies).size).toBe(1);
  });

  it("résultats `respondents` : nuls sans réponse d'une personne suivie, comptes par choix après", async () => {
    const { id, optionIds } = seedPoll({ visibility: "respondents", recipients: [K1, K2, OTHER] });
    seedResponse(id, OTHER, { option_ids: [optionIds[0]!] });
    expect((await json<PollPublicDetailDto>(await detailOf(id, as(K1, K2), asUser("parent")))).results).toBeNull();
    seedResponse(id, K1, { option_ids: [optionIds[0]!] });
    const { results } = await json<PollPublicDetailDto>(await detailOf(id, as(K1, K2), asUser("parent")));
    expect(results).toEqual({
      answered: 2,
      options: [
        { id: optionIds[0], label: "Vendredi", count: 2 },
        { id: optionIds[1], label: "Samedi", count: 0 },
        { id: optionIds[2], label: "Dimanche", count: 0 },
      ],
    });
  });

  it("résultats d'un choix multiple : un vote peut compter dans plusieurs choix", async () => {
    const { id, optionIds } = seedPoll({ answerType: "multiple", visibility: "respondents", recipients: [K1, OTHER] });
    seedResponse(id, OTHER, { option_ids: [optionIds[0]!, optionIds[2]!] });
    seedResponse(id, K1, { option_ids: [optionIds[0]!] });
    const { results } = await json<PollPublicDetailDto>(await detailOf(id, as(K1), asUser("parent")));
    expect(results?.options?.map((o) => o.count)).toEqual([2, 0, 1]);
    expect(results?.answered).toBe(2);
  });

  it("résultats `staff` : nuls même après une réponse", async () => {
    const { id, optionIds } = seedPoll({ visibility: "staff" });
    seedResponse(id, K1, { option_ids: [optionIds[0]!] });
    expect((await json<PollPublicDetailDto>(await detailOf(id, as(K1), asUser("parent")))).results).toBeNull();
  });

  it("texte libre : { answered } seulement, jamais les textes des autres", async () => {
    const { id } = seedPoll({ answerType: "text", visibility: "respondents", recipients: [K1, OTHER] });
    seedResponse(id, OTHER, { text_answer: SENTINEL_TEXT });
    seedResponse(id, K1, { text_answer: "Mon avis" });
    const res = await detailOf(id, as(K1), asUser("parent"));
    const text = await res.text();
    expect(JSON.parse(text).results).toEqual({ answered: 2 });
    for (const s of SENTINELS) expect(text).not.toContain(s);
    expect(JSON.parse(text).people[0].currentResponse.textAnswer).toBe("Mon avis");
  });

  it("aucune fuite : ni nom, ni e-mail, ni texte d'un autre destinataire", async () => {
    const { id, optionIds } = seedPoll({ visibility: "respondents", recipients: [K1, OTHER] });
    seedResponse(id, OTHER, { option_ids: [optionIds[0]!] });
    seedResponse(id, K1, { option_ids: [optionIds[1]!] });
    const text = await (await detailOf(id, as(K1), asUser("parent"))).text();
    for (const s of SENTINELS) expect(text).not.toContain(s);
    expect(JSON.parse(text).people).toHaveLength(1);
  });

  it("corps invalide : 400", async () => {
    const { id } = seedPoll();
    expect((await send(`/polls/${id}`, { tokens: [] }, asUser("parent"))).status).toBe(400);
  });
});
