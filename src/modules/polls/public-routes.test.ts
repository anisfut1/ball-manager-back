import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";
import { formatTeamNameWithGender } from "../../util/team-name.js";
import { resetRateLimits } from "../../security/rate-limit.js";
import type { ActionCenterDto } from "../../contracts/trainings.js";
import type { ClubPollAction, PollPublicDetailDto, PollRecipientListDto, PollResultsDto, PollDto } from "../../contracts/polls.js";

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
  /** `null` : sondage d'avant l'introduction du titre. */
  title?: string | null;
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
    title: seed.title === undefined ? "Repas du club" : seed.title,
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

  it("disparaît après closes_at ; un brouillon est absent ; un clos échu aussi", async () => {
    seedPoll({ closesInDays: -1 });
    seedPoll({ status: "closed", closesInDays: -1 });
    seedPoll({ status: "draft" });
    expect(pollActions(await homeOf("parent", [K1, K2]))).toEqual([]);
  });

  it("clos à la main avant sa date de fin : reste à l'accueil en lecture seule (open: false) ; un ouvert a open: true", async () => {
    const open = seedPoll({ closesInDays: 5 });
    const closed = seedPoll({ status: "closed", closesInDays: 3 });
    const actions = pollActions(await homeOf("parent", [K1, K2]));
    expect(actions.map((a) => [a.poll.id, a.open])).toEqual([[open.id, true], [closed.id, false]]);
  });

  it("sondage clos : disparaît de l'accueil une fois closes_at passé", async () => {
    seedPoll({ status: "closed", closesInDays: 1 });
    expect(pollActions(await homeOf("parent", [K1, K2]))).toHaveLength(1);
    vi.setSystemTime(new Date(NOW.getTime() + 2 * 86_400_000));
    expect(pollActions(await homeOf("parent", [K1, K2]))).toEqual([]);
  });

  it("tri : un sondage clos passe après toute action en attente, même si sa fin est plus proche", async () => {
    const closed = seedPoll({ status: "closed", closesInDays: 1 });
    const pending = seedPoll({ closesInDays: 9 });
    const answered = seedPoll({ closesInDays: 2 });
    for (const k of [K1, K2]) seedResponse(answered.id, k, { option_ids: [answered.optionIds[0]!] });
    const home = await homeOf("parent", [K1, K2]);
    expect(pollActions(home).map((a) => a.poll.id)).toEqual([pending.id, closed.id, answered.id]);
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
const errorCode = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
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
    expect(Object.keys(body.poll).sort()).toEqual(["answerType", "closesAt", "details", "id", "options", "question", "scope", "teamName", "title"]);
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

// ─── Réponse ─────────────────────────────────────────────────────────────────

const respond = (pollId: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => send(`/polls/${pollId}/respond`, body, headers);
const stored = (pollId: string, licencieId: string) => state.clubPollResponses.find((r) => r.poll_id === pollId && r.licencie_id === licencieId);

describe("répondre à un sondage", () => {
  it("parent pour son enfant (compte) : answered_via = account, answered_by_user_id = compte ; renvoie le détail", async () => {
    const { id, optionIds } = seedPoll();
    const res = await respond(id, { tokens: as(K1, K2), licencieId: K1, optionIds: [optionIds[1]!] }, asUser("parent"));
    expect(res.status).toBe(200);
    const body = await json<PollPublicDetailDto>(res);
    expect(body.people.find((p) => p.licencieId === K1)?.currentResponse).toMatchObject({ optionIds: [optionIds[1]], textAnswer: null });
    expect(body.people.find((p) => p.licencieId === K2)?.currentResponse).toBeNull();
    expect(stored(id, K1)).toMatchObject({ club_id: CLUB_A.id, option_ids: [optionIds[1]], text_answer: null, answered_via: "account", answered_by_user_id: "parent" });
  });

  it("lien personnel (appareil) : answered_via = device, answered_by_user_id = null", async () => {
    const { id, optionIds } = seedPoll({ recipients: [LINKY] });
    expect((await respond(id, { tokens: [LINKY_TOKEN], licencieId: LINKY, optionIds: [optionIds[0]!] })).status).toBe(200);
    expect(stored(id, LINKY)).toMatchObject({ answered_via: "device", answered_by_user_id: null });
  });

  it("cas mixte : compte connecté + lien personnel d'un licencié non rattaché au compte → 404 POLL_NOT_FOUND, comme l'accueil", async () => {
    const { id, optionIds } = seedPoll({ recipients: [K1, LINKY] });
    const tokens = [...as(K1), LINKY_TOKEN];
    const res = await respond(id, { tokens, licencieId: LINKY, optionIds: [optionIds[0]!] }, asUser("mixte"));
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe("POLL_NOT_FOUND");
    expect(stored(id, LINKY)).toBeUndefined();
    // L'accueil ne montre pas non plus ce licencié.
    const home = await send("/team-life/action-center", { tokens }, asUser("mixte"));
    expect((await json<ActionCenterDto>(home)).people.map((p) => p.licencieId)).toEqual([K1]);
    // La personne du compte, elle, répond normalement en « account ».
    expect((await respond(id, { tokens, licencieId: K1, optionIds: [optionIds[0]!] }, asUser("mixte"))).status).toBe(200);
    expect(stored(id, K1)).toMatchObject({ answered_via: "account", answered_by_user_id: "mixte" });
  });

  it("licencié du compte désigné par un lien personnel dans le corps, compte présent : refusé (404), comme l'accueil", async () => {
    const { id, optionIds } = seedPoll({ recipients: [K1] });
    state.publicTokens.push({ id: "tok-k1", club_id: CLUB_A.id, licencie_id: K1, token_hash: hashPublicToken("lien-k1-0123456789"), email: null, created_at: "2026-01-01T00:00:00Z", revoked_at: null, revoked_by: null } as never);
    expect((await respond(id, { tokens: ["lien-k1-0123456789"], licencieId: K1, optionIds: [optionIds[0]!] }, asUser("mixte"))).status).toBe(404);
    expect(stored(id, K1)).toBeUndefined();
  });

  it("session d'appareil (sans compte) : answered_via = device, answered_by_user_id = null", async () => {
    const { generateSessionSecret, sha256Hex } = await import("../device-auth/secrets.js");
    const secret = generateSessionSecret();
    const { id, optionIds } = seedPoll({ recipients: [LINKY] });
    state.deviceSessions.push({ id: "sess-linky", club_id: CLUB_A.id, platform: "ios", secret_hash: sha256Hex(secret), last_used_at: NOW.toISOString(), expires_at: inDays(5), revoked_at: null } as never);
    state.deviceSessionGrants.push({ session_id: "sess-linky", club_id: CLUB_A.id, licencie_id: LINKY, token_id: "tok-linky" } as never);
    const res = await respond(id, { tokens: as(LINKY), licencieId: LINKY, optionIds: [optionIds[0]!] }, { authorization: `Bearer ${secret}` });
    expect(res.status).toBe(200);
    expect(stored(id, LINKY)).toMatchObject({ answered_via: "device", answered_by_user_id: null });
  });

  it("modifier sa réponse : answered_at conservé, updated_at change, une seule ligne", async () => {
    const { id, optionIds } = seedPoll();
    seedResponse(id, K1, { option_ids: [optionIds[0]!] }, { answered_at: "2026-10-04T09:00:00.000Z", updated_at: "2026-10-04T09:00:00.000Z" });
    const res = await respond(id, { tokens: as(K1), licencieId: K1, optionIds: [optionIds[2]!] }, asUser("parent"));
    expect(res.status).toBe(200);
    const rows = state.clubPollResponses.filter((r) => r.poll_id === id && r.licencie_id === K1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ option_ids: [optionIds[2]], answered_at: "2026-10-04T09:00:00.000Z", updated_at: NOW.toISOString() });
  });

  it("passer d'un choix à un autre ne laisse jamais texte et choix ensemble", async () => {
    const { id, optionIds } = seedPoll({ answerType: "multiple" });
    expect((await respond(id, { tokens: as(K1), licencieId: K1, optionIds: [optionIds[0]!, optionIds[1]!] }, asUser("parent"))).status).toBe(200);
    expect(stored(id, K1)).toMatchObject({ option_ids: [optionIds[0], optionIds[1]], text_answer: null });
  });

  it("texte libre : réponse rognée enregistrée", async () => {
    const { id } = seedPoll({ answerType: "text" });
    expect((await respond(id, { tokens: as(K1), licencieId: K1, textAnswer: "  Mon avis  " }, asUser("parent"))).status).toBe(200);
    expect(stored(id, K1)).toMatchObject({ option_ids: null, text_answer: "Mon avis" });
  });

  describe("réponse invalide : 400 POLL_ANSWER_INVALID", () => {
    const cases: [string, "single" | "multiple" | "text", (o: string[], other: string) => Record<string, unknown>][] = [
      ["single avec 2 choix", "single", (o) => ({ optionIds: [o[0], o[1]] })],
      ["single sans choix", "single", () => ({ optionIds: [] })],
      ["single sans champ", "single", () => ({})],
      ["single avec un choix d'un autre sondage", "single", (_o, other) => ({ optionIds: [other] })],
      ["single avec du texte", "single", (o) => ({ optionIds: [o[0]], textAnswer: "non" })],
      ["multiple sans choix", "multiple", () => ({ optionIds: [] })],
      ["multiple avec doublon", "multiple", (o) => ({ optionIds: [o[0], o[0]] })],
      ["multiple avec un choix d'un autre sondage", "multiple", (o, other) => ({ optionIds: [o[0], other] })],
      ["choix qui n'est pas un identifiant", "single", () => ({ optionIds: ["pas-un-uuid"] })],
      ["texte vide", "text", () => ({ textAnswer: "" })],
      ["texte d'espaces", "text", () => ({ textAnswer: "   " })],
      ["texte de 1001 caractères", "text", () => ({ textAnswer: "a".repeat(1001) })],
      ["texte avec des choix", "text", () => ({ textAnswer: "oui", optionIds: ["88888888-8888-4888-8888-000000000001"] })],
      ["texte sans champ", "text", () => ({})],
    ];
    it.each(cases)("%s", async (_label, answerType, build) => {
      const { id, optionIds } = seedPoll({ answerType });
      const other = seedPoll({ recipients: [OTHER] }).optionIds[0]!;
      const res = await respond(id, { tokens: as(K1), licencieId: K1, ...build(optionIds, other) }, asUser("parent"));
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe("POLL_ANSWER_INVALID");
      expect(stored(id, K1)).toBeUndefined();
    });

    it("texte de 1000 caractères : accepté", async () => {
      const { id } = seedPoll({ answerType: "text" });
      expect((await respond(id, { tokens: as(K1), licencieId: K1, textAnswer: "a".repeat(1000) }, asUser("parent"))).status).toBe(200);
    });
  });

  it("sondage clos (statut ou date dépassée) : 409 POLL_CLOSED, rien d'enregistré", async () => {
    const closed = seedPoll({ status: "closed" });
    const expired = seedPoll({ closesInDays: -1 });
    for (const poll of [closed, expired]) {
      const res = await respond(poll.id, { tokens: as(K1), licencieId: K1, optionIds: [poll.optionIds[0]!] }, asUser("parent"));
      expect(res.status).toBe(409);
      expect(await errorCode(res)).toBe("POLL_CLOSED");
      expect(stored(poll.id, K1)).toBeUndefined();
    }
  });

  it("404 POLL_NOT_FOUND identique : licencié non suivi, non destinataire, autre club, lien `request`, sondage inconnu", async () => {
    const forK2 = seedPoll({ recipients: [K2] });
    const forOther = seedPoll({ recipients: [OTHER] });
    const otherClub = seedPoll({ clubId: CLUB_B.id, recipients: [ZOE] });
    const cleoPoll = seedPoll({ recipients: [CLEO] });
    const opt = (p: { optionIds: string[] }) => ({ optionIds: [p.optionIds[0]!] });
    const cases: [string, Response][] = [
      ["inconnu", await respond(UNKNOWN_POLL, { tokens: as(K1), licencieId: K1, ...opt(forK2) }, asUser("parent"))],
      ["licencié non suivi (OTHER)", await respond(forOther.id, { tokens: as(K1), licencieId: OTHER, ...opt(forOther) }, asUser("parent"))],
      ["suivi mais non destinataire (K1)", await respond(forK2.id, { tokens: as(K1, K2), licencieId: K1, ...opt(forK2) }, asUser("parent"))],
      ["licencié d'un autre compte", await respond(forK2.id, { tokens: as(K2), licencieId: K2, ...opt(forK2) }, asUser("solo"))],
      ["autre club", await respond(otherClub.id, { tokens: as(K1), licencieId: ZOE, ...opt(otherClub) }, asUser("parent"))],
      ["lien request", await respond(cleoPoll.id, { tokens: as(CLEO), licencieId: CLEO, ...opt(cleoPoll) }, asUser("cleo"))],
      ["id de sondage invalide", await respond("pas-un-uuid", { tokens: as(K1), licencieId: K1, ...opt(forK2) }, asUser("parent"))],
    ];
    const bodies: string[] = [];
    for (const [label, res] of cases) {
      expect(res.status, label).toBe(404);
      bodies.push(await res.text());
    }
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0]!).error.code).toBe("POLL_NOT_FOUND");
    expect(state.clubPollResponses).toEqual([]);
  });

  it("le 404 prime sur le 409 : sondage clos d'un licencié non destinataire", async () => {
    const closed = seedPoll({ status: "closed", recipients: [OTHER] });
    const res = await respond(closed.id, { tokens: as(K1), licencieId: K1, optionIds: [closed.optionIds[0]!] }, asUser("parent"));
    expect(res.status).toBe(404);
  });

  it("aucune fuite dans la réponse : ni nom, ni e-mail, ni texte d'un autre destinataire", async () => {
    const { id, optionIds } = seedPoll({ visibility: "respondents", recipients: [K1, OTHER] });
    seedResponse(id, OTHER, { option_ids: [optionIds[0]!] });
    const res = await respond(id, { tokens: as(K1), licencieId: K1, optionIds: [optionIds[1]!] }, asUser("parent"));
    const text = await res.text();
    for (const s of SENTINELS) expect(text).not.toContain(s);
    expect(JSON.parse(text).results.answered).toBe(2);
  });

  it("corps invalide : 400", async () => {
    const { id } = seedPoll();
    expect((await respond(id, { tokens: as(K1) }, asUser("parent"))).status).toBe(400);
    expect((await respond(id, { licencieId: K1 }, asUser("parent"))).status).toBe(400);
  });
});

describe("résultats admin après des réponses publiques", () => {
  it("results.totals.answered, byCategory et recipients?status=answered les reflètent", async () => {
    state.memberships.push({ id: "55555555-5555-4555-8555-000000000001", club_id: CLUB_A.id, user_id: "admin", status: "active" });
    state.roles.push({ membership_id: "55555555-5555-4555-8555-000000000001", role: "club_admin", scope_team_id: null });
    const admin = (path: string, init: { method?: string; body?: unknown } = {}) =>
      app.request(`/v1/clubs/${CLUB_A.id}/polls${path}`, { method: init.method ?? "GET", headers: { "content-type": "application/json", ...asUser("admin") }, body: init.body === undefined ? undefined : JSON.stringify(init.body) });

    const created = await json<PollDto>(await admin("", { method: "POST", body: { title: "Repas du club", question: "Repas du club ?", answerType: "single", options: ["Vendredi", "Samedi"], closesAt: inDays(7), audience: { type: "all" }, resultsVisibility: "respondents" } }));
    expect((await admin(`/${created.id}/send`, { method: "POST" })).status).toBe(200);
    const [friday, saturday] = created.options.map((o) => o.id);

    expect((await respond(created.id, { tokens: as(K1, K2), licencieId: K1, optionIds: [friday!] }, asUser("parent"))).status).toBe(200);
    expect((await respond(created.id, { tokens: as(K1, K2), licencieId: K2, optionIds: [saturday!] }, asUser("parent"))).status).toBe(200);
    expect((await respond(created.id, { tokens: [LINKY_TOKEN], licencieId: LINKY, optionIds: [friday!] })).status).toBe(200);

    const results = await json<PollResultsDto>(await admin(`/${created.id}/results`));
    expect(results.totals.answered).toBe(3);
    expect(results.options.map((o) => [o.label, o.count])).toEqual([["Vendredi", 2], ["Samedi", 1]]);
    expect(results.byCategory.reduce((sum, c) => sum + c.answered, 0)).toBe(3);

    const answered = await json<PollRecipientListDto>(await admin(`/${created.id}/recipients?status=answered`));
    expect(answered.recipients.map((r) => r.licencieId).sort()).toEqual([K1, K2, LINKY].sort());
    expect(answered.recipients.find((r) => r.licencieId === K2)?.response?.optionLabels).toEqual(["Samedi"]);

    // Changer d'avis met à jour les résultats, sans doubler la ligne.
    expect((await respond(created.id, { tokens: as(K1), licencieId: K1, optionIds: [saturday!] }, asUser("parent"))).status).toBe(200);
    const after = await json<PollResultsDto>(await admin(`/${created.id}/results`));
    expect(after.totals.answered).toBe(3);
    expect(after.options.map((o) => o.count)).toEqual([1, 2]);
  });
});

describe("titre du sondage côté licencié", () => {
  it("l'action CLUB_POLL et le détail portent le titre ; un ancien sondage donne null", async () => {
    const titled = seedPoll({ title: "Repas de fin d'année" });
    const legacy = seedPoll({ title: null });
    const actions = pollActions(await homeOf("parent", [K1, K2]));
    expect(Object.fromEntries(actions.map((a) => [a.poll.id, a.poll.title]))).toEqual({ [titled.id]: "Repas de fin d'année", [legacy.id]: null });
    for (const [pollId, expected] of [[titled.id, "Repas de fin d'année"], [legacy.id, null]] as const) {
      const res = await detailOf(pollId, as(K1, K2), asUser("parent"));
      expect(res.status).toBe(200);
      expect((await json<PollPublicDetailDto>(res)).poll.title).toBe(expected);
    }
  });
});

describe("réouverture : on peut de nouveau répondre", () => {
  it("clos : POLL_CLOSED ; rouvert par l'admin : la réponse est enregistrée", async () => {
    state.memberships.push({ id: "55555555-5555-4555-8555-000000000001", club_id: CLUB_A.id, user_id: "admin", status: "active" });
    state.roles.push({ membership_id: "55555555-5555-4555-8555-000000000001", role: "club_admin", scope_team_id: null });
    const admin = (path: string, body?: unknown) =>
      app.request(`/v1/clubs/${CLUB_A.id}/polls${path}`, { method: "POST", headers: { "content-type": "application/json", ...asUser("admin") }, body: body === undefined ? undefined : JSON.stringify(body) });
    const { id, optionIds } = seedPoll({ status: "closed", recipients: [K1] });

    const refused = await respond(id, { tokens: as(K1), licencieId: K1, optionIds: [optionIds[0]!] }, asUser("parent"));
    expect(refused.status).toBe(409);

    expect((await admin(`/${id}/reopen`)).status).toBe(200);
    const ok = await respond(id, { tokens: as(K1), licencieId: K1, optionIds: [optionIds[0]!] }, asUser("parent"));
    expect(ok.status).toBe(200);
    const detail = await json<PollPublicDetailDto>(ok);
    expect(detail.open).toBe(true);
    expect(detail.people[0]?.currentResponse?.optionIds).toEqual([optionIds[0]]);
  });
});
