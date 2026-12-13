import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";
import { resetRateLimits } from "../../security/rate-limit.js";
import type { PollDto } from "../../contracts/polls.js";

/** Suppression définitive d'un sondage (admin et coach). Données fictives. */
let state: FakeClubSupabaseState;
const users: Record<string, string> = { coachacct: "coachacct@example.test", req: "req@example.test", p1acct: "p1acct@example.test", webadmin: "webadmin@example.test", holder: "holder@example.test", corr: "corr@example.test", joueur: "joueur@example.test", adminb: "adminb@example.test" };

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
  // Admin web : compte club_admin sans fiche rattachée (son prénom vient du nom d'affichage).
  state.memberships.push({ id: "m-web", club_id: CLUB_A.id, user_id: "webadmin", status: "active" });
  state.roles.push({ membership_id: "m-web", role: "club_admin", scope_team_id: null });
  state.profiles.push({ user_id: "webadmin", display_name: "Wanda Admin" });
  for (const [id, user, role] of [["m-corr", "corr", "correspondant_club"], ["m-joueur", "joueur", "joueur"]] as const) {
    state.memberships.push({ id, club_id: CLUB_A.id, user_id: user, status: "active" });
    state.roles.push({ membership_id: id, role, scope_team_id: null });
  }
  state.memberships.push({ id: "m-b", club_id: CLUB_B.id, user_id: "adminb", status: "active" });
  state.roles.push({ membership_id: "m-b", role: "club_admin", scope_team_id: null });
});

afterEach(() => vi.useRealTimers());


const admin = (pollId: string, as = "webadmin", clubId: string = CLUB_A.id) =>
  app.request(`/v1/clubs/${clubId}/polls/${pollId}`, { method: "DELETE", headers: { authorization: `Bearer jwt-${as}` } });

/** Un sondage d'équipe envoyé par le coach de l'U15, avec réponse, relance et notifications. */
async function sentTeamPoll(): Promise<PollDto> {
  const res = await create(COACH15);
  expect(res.status).toBe(200);
  return json<PollDto>(res);
}
/** Sondage club brouillon, inséré directement. */
function insertPoll(id: string, status: "draft" | "sent" | "closed", extra: Record<string, unknown> = {}) {
  state.clubPolls.push({ id, club_id: CLUB_A.id, scope: "club", status, question: "Repas du club ?", answer_type: "single", audience_type: "all", closes_at: inDays(3), ...extra });
  state.clubPollOptions.push({ id: `${id.slice(0, -4)}a00${id.slice(-1)}`, poll_id: id, club_id: CLUB_A.id, position: 0, label: "Oui" });
  state.clubPollRecipients.push({ poll_id: id, club_id: CLUB_A.id, licencie_id: P1, category: null, team_id: null, reachable: true });
  state.clubPollResponses.push({ poll_id: id, club_id: CLUB_A.id, licencie_id: P1, option_ids: [`${id.slice(0, -4)}a00${id.slice(-1)}`], text_answer: null, answered_via: "account", answered_at: NOW.toISOString() });
  state.responseReminders.push({ id: `${id.slice(0, -4)}b00${id.slice(-1)}`, club_id: CLUB_A.id, subject_type: "club_poll", subject_id: id, automatic: true });
}
const outbox = (dedupeKey: string, status = "pending") => state.notificationOutbox.push({ id: `ob-${dedupeKey}`, club_id: CLUB_A.id, kind: "POLL_NEW", dedupe_key: dedupeKey, licencie_ids: [P1], title: "t", body: "b", path: "/p", status });
const statusOf = (dedupeKey: string) => state.notificationOutbox.find((r) => r.dedupe_key === dedupeKey)?.status;

const P_DRAFT = "99999999-9999-4999-8999-0000000d0001";
const P_SENT = "99999999-9999-4999-8999-0000000d0002";
const P_CLOSED = "99999999-9999-4999-8999-0000000d0003";
const P_OTHER = "99999999-9999-4999-8999-0000000d0004";

describe("DELETE /v1/clubs/:clubId/polls/:pollId", () => {
  it.each([["draft", P_DRAFT], ["sent", P_SENT], ["closed", P_CLOSED]] as const)("admin et correspondant suppriment un sondage %s (204)", async (status, id) => {
    for (const as of ["webadmin", "corr"]) {
      state.clubPolls = [];
      insertPoll(id, status);
      const res = await admin(id, as);
      expect(res.status).toBe(204);
      expect(state.clubPolls).toEqual([]);
    }
  });

  it("sondage d'équipe envoyé : supprimé aussi", async () => {
    const poll = await sentTeamPoll();
    expect((await admin(poll.id)).status).toBe(204);
    expect(state.clubPolls).toEqual([]);
    expect(state.clubPollRecipients).toEqual([]);
  });

  it("options, destinataires, réponses et relances disparaissent ; un autre sondage reste intact", async () => {
    insertPoll(P_SENT, "sent");
    insertPoll(P_OTHER, "sent");
    expect((await admin(P_SENT)).status).toBe(204);
    for (const rows of [state.clubPollOptions, state.clubPollRecipients, state.clubPollResponses, state.responseReminders]) {
      expect(rows.map((r) => r.poll_id ?? r.subject_id)).toEqual([P_OTHER]);
    }
    expect(state.clubPolls.map((p) => p.id)).toEqual([P_OTHER]);
  });

  it("joueur : 403 POLL_MANAGER_REQUIRED, rien de supprimé", async () => {
    insertPoll(P_SENT, "sent");
    const res = await admin(P_SENT, "joueur");
    expect(res.status).toBe(403);
    expect(await errorOf(res)).toBe("POLL_MANAGER_REQUIRED");
    expect(state.clubPolls).toHaveLength(1);
  });

  it("inconnu ou d'un autre club : 404", async () => {
    insertPoll(P_SENT, "sent");
    expect((await admin(P_OTHER)).status).toBe(404);
    expect((await admin(P_SENT, "adminb", CLUB_B.id)).status).toBe(404);
    expect(state.clubPolls).toHaveLength(1);
  });

  it("annule les notifications en attente du sondage, pas celles déjà envoyées ni celles d'un autre sondage", async () => {
    insertPoll(P_SENT, "sent");
    insertPoll(P_OTHER, "sent");
    const remindId = "99999999-9999-4999-8999-0000000d00aa";
    state.responseReminders.push({ id: remindId, club_id: CLUB_A.id, subject_type: "club_poll", subject_id: P_SENT, automatic: false, sent_by_user_id: "webadmin" });
    for (const key of [`poll:${P_SENT}:new`, `poll-auto:${P_SENT}`, `reminder:${remindId}`, `poll:${P_OTHER}:new`, `reminder:${P_OTHER.slice(0, -4)}b00${P_OTHER.slice(-1)}`]) outbox(key);
    outbox(`poll-auto:${P_SENT}x`, "sent");
    state.notificationOutbox.find((r) => r.dedupe_key === `poll:${P_SENT}:new`)!.status = "sent";
    expect((await admin(P_SENT)).status).toBe(204);
    expect(statusOf(`poll:${P_SENT}:new`)).toBe("sent");
    expect(statusOf(`poll-auto:${P_SENT}`)).toBe("expired");
    expect(statusOf(`reminder:${remindId}`)).toBe("expired");
    expect(statusOf(`poll:${P_OTHER}:new`)).toBe("pending");
    expect(statusOf(`reminder:${P_OTHER.slice(0, -4)}b00${P_OTHER.slice(-1)}`)).toBe("pending");
    expect(statusOf(`poll-auto:${P_SENT}x`)).toBe("sent");
  });

  it("une notification en cours d'envoi (sending) n'est pas touchée", async () => {
    insertPoll(P_SENT, "sent");
    outbox(`poll:${P_SENT}:new`, "sending");
    expect((await admin(P_SENT)).status).toBe(204);
    expect(statusOf(`poll:${P_SENT}:new`)).toBe("sending");
  });
});
