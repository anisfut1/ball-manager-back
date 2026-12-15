import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow, type FakeMatchRow } from "../../test-support/fake-club-supabase.js";
import type { PushSender } from "./apns.js";
import { notifyConvocationDeclined, notifyCoachTask, notifyLaundryAssigned, notifyTableAssigned, notifyTableRemoved } from "./hooks.js";
import { reopenPoll, type PollRow } from "../polls/service.js";
import { isQuietHour, runReminders, whenLabel } from "./reminders.js";
import { setPushSenderFactoryForTests } from "./service.js";

/** Rappels programmés et déclencheurs sur action (APNs simulé, données fictives). */
let state: FakeClubSupabaseState;
const db = () => buildFakeClubSupabase(state);

const CLUB = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const U15 = "11111111-1111-4111-8111-000000000015";
const LINA = "44444444-4444-4444-8444-000000000001";
const HUGO = "44444444-4444-4444-8444-000000000002";
const EMMA = "44444444-4444-4444-8444-000000000003";
const COACH = "44444444-4444-4444-8444-000000000009";
const ADMIN = "44444444-4444-4444-8444-000000000010";

function lic(id: string, firstName: string, extra: Record<string, unknown> = {}): FakeLicencieRow {
  return { id, club_id: CLUB.id, first_name: firstName, last_name: "MARTIN", license_number: null, birth_date: "2012-01-01", email: null, phone: null, photo_url: null, active: true, team_id: U15, ...extra } as FakeLicencieRow;
}
function match(id: string, datetime: string, extra: Partial<FakeMatchRow> = {}): FakeMatchRow {
  return { id, club_id: CLUB.id, numero: null, journee: null, match_datetime: datetime, is_home: true, opponent_name: "Adversaire", venue_raw_label: null, score_home: null, score_away: null, status: "scheduled", emarque_status: "not_applicable", team_id: U15, ...extra };
}
const outbox = () => state.notificationOutbox as { kind: string; dedupe_key: string; licencie_ids: string[]; title: string; body: string; path: string }[];
const byKey = (prefix: string) => outbox().filter((n) => n.dedupe_key.startsWith(prefix));

// Vendredi 4 décembre 2026, 12:00 à Paris.
const NOW = new Date("2026-12-04T11:00:00.000Z");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB }],
    teams: [{ id: U15, club_id: CLUB.id, name: "U15", sexe: "F", active: true }],
    licencies: [
      lic(LINA, "Lina"),
      lic(HUGO, "Hugo"),
      lic(EMMA, "Emma"),
      lic(COACH, "Coach", { team_id: null, public_coach: true, coached_team_ids: [U15] }),
      lic(ADMIN, "Admin", { team_id: null, public_admin: true }),
    ],
  });
  const sender: PushSender = { send: async () => ({ ok: true }), close: () => {} };
  setPushSenderFactoryForTests(() => sender);
});
afterEach(() => vi.useRealTimers());

describe("heures calmes et libellés", () => {
  it("rien entre 22 h et 7 h, heure du club", () => {
    expect(isQuietHour(new Date("2026-12-04T05:30:00Z"), "Europe/Paris")).toBe(true); // 6 h 30
    expect(isQuietHour(new Date("2026-12-04T06:00:00Z"), "Europe/Paris")).toBe(false); // 7 h
    expect(isQuietHour(new Date("2026-12-04T20:59:00Z"), "Europe/Paris")).toBe(false); // 21 h 59
    expect(isQuietHour(new Date("2026-12-04T21:00:00Z"), "Europe/Paris")).toBe(true); // 22 h
  });
  it("« aujourd'hui » ou « demain », à l'heure locale", () => {
    expect(whenLabel("2026-12-04T19:00:00Z", NOW, "Europe/Paris")).toBe("aujourd'hui à 20:00");
    expect(whenLabel("2026-12-05T09:30:00Z", NOW, "Europe/Paris")).toBe("demain à 10:30");
  });
  it("la nuit, aucun rappel n'est mis en file", async () => {
    state.trainingOccurrences = [{ id: "o1", club_id: CLUB.id, team_id: U15, starts_at: "2026-12-05T08:00:00Z", status: "scheduled" }];
    expect((await runReminders(db(), { now: new Date("2026-12-04T22:30:00Z") })).queued).toBe(0);
    expect(outbox()).toHaveLength(0);
  });
});

describe("rappels d'entraînement", () => {
  it("la veille : seulement ceux qui n'ont dit ni présent ni absent, une seule fois", async () => {
    state.trainingOccurrences = [{ id: "o1", club_id: CLUB.id, team_id: U15, starts_at: "2026-12-05T09:00:00Z", status: "scheduled" }];
    state.trainingResponses = [{ id: "r1", club_id: CLUB.id, occurrence_id: "o1", licencie_id: LINA, response: "PRESENT" }];
    await runReminders(db());
    const [reminder] = byKey("training-response:o1");
    expect(reminder?.kind).toBe("TRAINING_RESPONSE_REMINDER");
    expect([...(reminder?.licencie_ids ?? [])].sort()).toEqual([HUGO, EMMA].sort());
    expect(reminder?.body).toContain("demain à 10:00");
    await runReminders(db(), { now: new Date(NOW.getTime() + 15 * 60_000) });
    expect(byKey("training-response:o1")).toHaveLength(1);
    expect(byKey("training-reminder:")).toHaveLength(0); // trop tôt pour le rappel du jour
  });
  it("un coach-joueur de l'équipe, sans réponse, ne reçoit pas le rappel de réponse (ni le rappel du jour, qui garde l'effectif complet)", async () => {
    const COACH_PLAYER = "44444444-4444-4444-8444-000000000011";
    state.licencies.push(lic(COACH_PLAYER, "Coralie", { public_coach: true, coached_team_ids: [U15] }));
    state.trainingOccurrences = [{ id: "o1", club_id: CLUB.id, team_id: U15, starts_at: "2026-12-05T09:00:00Z", status: "scheduled" }];
    await runReminders(db());
    expect([...byKey("training-response:o1")[0]!.licencie_ids].sort()).toEqual([LINA, HUGO, EMMA].sort());
    // Rappel du jour (« training-reminder ») : fenêtre et effectif inchangés.
    state.trainingOccurrences = [{ id: "o2", club_id: CLUB.id, team_id: U15, starts_at: "2026-12-04T13:30:00Z", status: "scheduled" }];
    await runReminders(db(), { now: new Date(NOW.getTime() + 1000) });
    expect(byKey("training-reminder:o2")[0]!.licencie_ids).toContain(COACH_PLAYER);
  });
  it("le jour même, 3 h avant : toute l'équipe sauf ceux qui ont dit absent", async () => {
    state.trainingOccurrences = [{ id: "o2", club_id: CLUB.id, team_id: U15, starts_at: "2026-12-04T13:30:00Z", status: "scheduled" }];
    state.trainingResponses = [{ id: "r1", club_id: CLUB.id, occurrence_id: "o2", licencie_id: HUGO, response: "ABSENT" }];
    await runReminders(db());
    const [reminder] = byKey("training-reminder:o2");
    expect([...(reminder?.licencie_ids ?? [])].sort()).toEqual([LINA, EMMA].sort());
    expect(byKey("training-response:")).toHaveLength(0); // moins de 3 h : plus de relance de réponse
  });
  it("jamais pour une séance annulée ou déjà commencée", async () => {
    state.trainingOccurrences = [
      { id: "o3", club_id: CLUB.id, team_id: U15, starts_at: "2026-12-05T09:00:00Z", status: "cancelled" },
      { id: "o4", club_id: CLUB.id, team_id: U15, starts_at: "2026-12-04T10:30:00Z", status: "scheduled" },
    ];
    await runReminders(db());
    expect(outbox()).toHaveLength(0);
  });
});

describe("rappels de match, de convocation et de table", () => {
  it("sans convocation : rappel de la veille à toute l'équipe ; rien à plus de 24 h", async () => {
    state.matches = [match("m1", "2026-12-05T09:00:00Z", { is_home: false }), match("m2", "2026-12-06T09:00:00Z", { is_home: false })];
    await runReminders(db());
    const reminders = byKey("match-reminder:");
    expect(reminders.map((r) => r.dedupe_key)).toEqual(["match-reminder:m1"]);
    expect([...reminders[0]!.licencie_ids].sort()).toEqual([LINA, HUGO, EMMA].sort());
    expect(reminders[0]!.path).toBe("/public/club-a/matchs/m1");
  });
  it("convocation envoyée : relance des sans-réponse à J-2, rappel de match aux convoqués non absents", async () => {
    state.matches = [match("m1", "2026-12-05T09:00:00Z", { is_home: false })];
    state.convocations = [{ id: "c1", club_id: CLUB.id, match_id: "m1", team_id: U15, revision: 2, sent_at: "2026-12-01T10:00:00Z", reminded_at: null }];
    state.convocationRecipients = [
      { id: "x1", club_id: CLUB.id, convocation_id: "c1", licencie_id: LINA, response: "CONFIRMED", removed_at: null },
      { id: "x2", club_id: CLUB.id, convocation_id: "c1", licencie_id: HUGO, response: "PENDING", removed_at: null },
      { id: "x3", club_id: CLUB.id, convocation_id: "c1", licencie_id: EMMA, response: "DECLINED", removed_at: null },
    ];
    await runReminders(db());
    expect(byKey("auto-convocation-reminder:c1:r2")[0]?.licencie_ids).toEqual([HUGO]);
    expect([...byKey("match-reminder:m1")[0]!.licencie_ids].sort()).toEqual([LINA, HUGO].sort());
  });
  it("pas de relance automatique si le coach vient d'envoyer ou de relancer", async () => {
    state.matches = [match("m1", "2026-12-05T20:00:00Z", { is_home: false })];
    state.convocations = [{ id: "c1", club_id: CLUB.id, match_id: "m1", team_id: U15, revision: 1, sent_at: "2026-12-04T09:00:00Z", reminded_at: null }];
    state.convocationRecipients = [{ id: "x2", club_id: CLUB.id, convocation_id: "c1", licencie_id: HUGO, response: "PENDING", removed_at: null }];
    await runReminders(db());
    expect(byKey("auto-convocation-reminder:")).toHaveLength(0);
  });
  it("table à domicile : rappel aux désignés la veille, alerte aux responsables si incomplète", async () => {
    state.matches = [match("m1", "2026-12-05T09:00:00Z")];
    state.tableAssignments = [{ id: "t1", club_id: CLUB.id, match_id: "m1", licencie_id: LINA, role: "SCORER" } as never];
    await runReminders(db());
    expect(byKey("table-eve:m1")[0]?.licencie_ids).toEqual([LINA]);
    expect(byKey("table-incomplete:m1")[0]?.licencie_ids).toEqual([ADMIN]);
    expect(byKey("table-soon:")).toHaveLength(0);
  });
  it("match annulé : aucun rappel", async () => {
    state.matches = [match("m1", "2026-12-05T09:00:00Z", { status: "cancelled" })];
    await runReminders(db());
    expect(outbox()).toHaveLength(0);
  });
});

describe("déclencheurs sur action", () => {
  const future = "2026-12-06T14:00:00Z";
  it("table : le désigné est prévenu, jamais celui qui s'inscrit lui-même ; l'ancien titulaire remplacé aussi", async () => {
    await notifyTableAssigned(db(), { clubId: CLUB.id, matchId: "m1", role: "SCORER", licencieId: LINA, previousLicencieId: null, actorLicencieId: LINA, matchDatetime: future });
    expect(outbox()).toHaveLength(0);
    await notifyTableAssigned(db(), { clubId: CLUB.id, matchId: "m1", role: "SCORER", licencieId: HUGO, previousLicencieId: LINA, actorLicencieId: null, matchDatetime: future });
    expect(outbox().map((n) => [n.kind, n.licencie_ids])).toEqual([
      ["TABLE_ASSIGNED", [HUGO]],
      ["TABLE_REMOVED", [LINA]],
    ]);
  });
  it("table : retiré par un responsable → le titulaire ; désistement → les responsables ; match passé → rien", async () => {
    await notifyTableRemoved(db(), { clubId: CLUB.id, matchId: "m1", role: "SCORER", licencieId: LINA, actorLicencieId: ADMIN, matchDatetime: future });
    await notifyTableRemoved(db(), { clubId: CLUB.id, matchId: "m1", role: "TIMEKEEPER", licencieId: HUGO, actorLicencieId: HUGO, matchDatetime: future });
    await notifyTableRemoved(db(), { clubId: CLUB.id, matchId: "m0", role: "SCORER", licencieId: LINA, actorLicencieId: ADMIN, matchDatetime: "2026-12-01T14:00:00Z" });
    expect(outbox().map((n) => [n.kind, n.licencie_ids])).toEqual([
      ["TABLE_REMOVED", [LINA]],
      ["TABLE_WITHDRAWN", [ADMIN]],
    ]);
  });
  it("lavage, tâche de coach et absence sur convocation vont à la bonne personne, sans nom dans le texte", async () => {
    await notifyLaundryAssigned(db(), { clubId: CLUB.id, matchId: "m1", licencieId: EMMA, actorLicencieId: COACH, assignedAt: "2026-12-04T11:00:00Z" });
    await notifyCoachTask(db(), { clubId: CLUB.id, taskId: "task-1", licencieId: null });
    await notifyConvocationDeclined(db(), { clubId: CLUB.id, matchId: "m1", teamId: U15, licencieId: HUGO, actorLicencieId: HUGO, respondedAt: "2026-12-04T11:00:00Z" });
    expect(outbox().map((n) => [n.kind, n.licencie_ids])).toEqual([
      ["LAUNDRY_ASSIGNED", [EMMA]],
      ["COACH_TASK_NEW", [COACH]],
      ["CONVOCATION_DECLINED", [COACH]],
    ]);
    for (const n of outbox()) expect(`${n.title} ${n.body}`).not.toMatch(/Lina|Hugo|Emma|MARTIN/);
  });
});

describe("rappels automatiques : historique et limites partagés avec les relances manuelles", () => {
  const H = 3_600_000;
  const ago = (hours: number) => new Date(NOW.getTime() - hours * H).toISOString();
  const later = (hours: number) => new Date(NOW.getTime() + hours * H).toISOString();
  const POLL = "aaaaaaaa-1111-4111-8111-000000000001";
  const OCC = "bbbbbbbb-1111-4111-8111-000000000001";
  const CONV = "cccccccc-1111-4111-8111-000000000001";
  const rows = () => state.responseReminders as { id: string; subject_type: string; subject_id: string; automatic: boolean; licencie_ids: string[]; message: string | null; created_at: string; team_id: string | null }[];

  /** Sondage ouvert qui se termine dans `closesInHours` ; Lina a répondu, Hugo (joignable) non, Emma (non joignable) non. */
  function seedPoll(over: Record<string, unknown> = {}, closesInHours = 24) {
    state.clubPolls.push({
      id: POLL, club_id: CLUB.id, scope: "club", question: "Q ?", details: null, answer_type: "single", audience_type: "all", audience_categories: [], audience_no_category: false, audience_team_ids: [],
      status: "sent", results_visibility: "staff", auto_remind: true, closes_at: later(closesInHours), sent_at: ago(24), closed_at: null, created_at: ago(30), updated_at: ago(24), targeted_count: 3, reachable_count: 2, ...over,
    });
    state.clubPollRecipients.push(
      { poll_id: POLL, club_id: CLUB.id, licencie_id: LINA, category: null, team_id: null, reachable: true },
      { poll_id: POLL, club_id: CLUB.id, licencie_id: HUGO, category: null, team_id: null, reachable: true },
      { poll_id: POLL, club_id: CLUB.id, licencie_id: EMMA, category: null, team_id: null, reachable: false },
    );
    state.clubPollResponses.push({ poll_id: POLL, club_id: CLUB.id, licencie_id: LINA, option_ids: [], text_answer: null, answered_at: ago(1) });
  }
  const previous = (subjectType: string, subjectId: string, createdAt: string, extra: Record<string, unknown> = {}) =>
    state.responseReminders.push({ id: `prev-${state.responseReminders.length}`, club_id: CLUB.id, subject_type: subjectType, subject_id: subjectId, team_id: null, automatic: false, sent_by_user_id: "u", sent_by_licencie_id: null, licencie_ids: [HUGO], message: null, created_at: createdAt, ...extra });
  function seedTraining() {
    state.trainingOccurrences = [{ id: OCC, club_id: CLUB.id, team_id: U15, starts_at: "2026-12-05T09:00:00Z", status: "scheduled" }];
  }
  function seedConvocation(sentAt = "2026-12-01T10:00:00Z") {
    state.matches = [match("m1", "2026-12-05T09:00:00Z", { is_home: false })];
    state.convocations = [{ id: CONV, club_id: CLUB.id, match_id: "m1", team_id: U15, revision: 2, sent_at: sentAt, reminded_at: null }];
    state.convocationRecipients = [{ id: "x2", club_id: CLUB.id, convocation_id: CONV, licencie_id: HUGO, response: "PENDING", removed_at: null }];
  }

  describe("sondages", () => {
    it("dans la fenêtre : une relance automatique aux joignables sans réponse, une seule fois (idempotence)", async () => {
      seedPoll();
      await runReminders(db());
      expect(byKey("poll-auto:")).toHaveLength(1);
      expect(byKey("poll-auto:")[0]).toMatchObject({ kind: "POLL_REMINDER", dedupe_key: `poll-auto:${POLL}`, licencie_ids: [HUGO], title: "Réponse attendue", body: "Le club attend ta réponse à un sondage." });
      expect(rows()).toHaveLength(1);
      expect(rows()[0]).toMatchObject({ subject_type: "club_poll", subject_id: POLL, automatic: true, licencie_ids: [HUGO], message: null });
      // Passages suivants : ni notification ni ligne de plus.
      await runReminders(db(), { now: new Date(NOW.getTime() + 15 * 60_000) });
      await runReminders(db(), { now: new Date(NOW.getTime() + 13 * H) });
      expect(byKey("poll-auto:")).toHaveLength(1);
      expect(rows()).toHaveLength(1);
    });

    const reopenNow = () => reopenPoll({ db: db(), clubId: CLUB.id }, state.clubPolls[0] as unknown as PollRow, undefined, new Date());

    it("réouverture : la relance automatique déjà envoyée avant la clôture ne repart pas (même clé poll-auto:<id>)", async () => {
      seedPoll();
      await runReminders(db());
      expect(byKey("poll-auto:")).toHaveLength(1);
      expect(rows()).toHaveLength(1);
      // Clos à la main, puis rouvert avec la même date de fin (encore dans la fenêtre des 48 h).
      state.clubPolls[0]!.status = "closed";
      state.clubPolls[0]!.closed_at = NOW.toISOString();
      await reopenNow();
      expect(state.clubPolls[0]).toMatchObject({ status: "sent", closed_at: null });
      expect(byKey("poll:")).toHaveLength(1); // la notification de réouverture, pas une relance
      expect(byKey("poll:")[0]).toMatchObject({ kind: "POLL_REOPENED", licencie_ids: [HUGO] });
      for (const hours of [1, 13, 30]) {
        await runReminders(db(), { now: new Date(NOW.getTime() + hours * H) });
      }
      expect(byKey("poll-auto:")).toHaveLength(1);
      expect(rows()).toHaveLength(1);
    });

    it("réouverture : une relance automatique jamais envoyée reste possible dans les 48 h avant la nouvelle fin", async () => {
      seedPoll({}, 60);
      await runReminders(db());
      expect(byKey("poll-auto:")).toHaveLength(0);
      state.clubPolls[0]!.status = "closed";
      await reopenNow();
      await runReminders(db(), { now: new Date(NOW.getTime() + 20 * H) });
      expect(byKey("poll-auto:")).toHaveLength(1);
      expect(byKey("poll-auto:")[0]!.licencie_ids).toEqual([HUGO]);
    });

    it.each(["club", "team"])("rappel automatique (%s) : le lien mène à l'espace licencié", async (scope) => {
      seedPoll({ scope });
      await runReminders(db());
      expect(byKey("poll-auto:")).toHaveLength(1);
      expect(byKey("poll-auto:")[0]!.path).toBe(`/public/club-a/sondages/${POLL}`);
    });

    it("fenêtre : 48 h avant la fin au plus, 2 h au moins ; brouillon, clos ou échu : rien", async () => {
      seedPoll({}, 60);
      await runReminders(db());
      expect(outbox()).toHaveLength(0);
      state.clubPolls[0]!.closes_at = later(1.5);
      await runReminders(db());
      expect(outbox()).toHaveLength(0);
      state.clubPolls[0]!.closes_at = later(47);
      state.clubPolls[0]!.status = "closed";
      await runReminders(db());
      expect(outbox()).toHaveLength(0);
      state.clubPolls[0]!.status = "sent";
      await runReminders(db());
      expect(byKey("poll-auto:")).toHaveLength(1);
    });

    it("sautée : heures calmes, auto_remind désactivé, relance < 12 h (manuelle ou automatique), quota atteint", async () => {
      seedPoll({ auto_remind: false });
      await runReminders(db());
      expect(outbox()).toHaveLength(0);

      state.clubPolls[0]!.auto_remind = true;
      expect((await runReminders(db(), { now: new Date("2026-12-04T22:30:00Z") })).queued).toBe(0); // 23 h 30 à Paris
      expect(outbox()).toHaveLength(0);

      previous("club_poll", POLL, ago(2)); // relance manuelle récente
      await runReminders(db());
      expect(outbox()).toHaveLength(0);
      state.responseReminders = [];
      previous("club_poll", POLL, ago(2), { automatic: true, sent_by_user_id: null }); // automatique récente
      await runReminders(db());
      expect(outbox()).toHaveLength(0);

      state.responseReminders = [];
      previous("club_poll", POLL, ago(60));
      previous("club_poll", POLL, ago(50));
      previous("club_poll", POLL, ago(40)); // 3 déjà : quota atteint
      await runReminders(db());
      expect(outbox()).toHaveLength(0);
      expect(rows()).toHaveLength(3);
    });

    it("relance manuelle ancienne (> 12 h) : le rappel part et compte dans le quota", async () => {
      seedPoll();
      previous("club_poll", POLL, ago(13));
      await runReminders(db());
      expect(byKey("poll-auto:")).toHaveLength(1);
      expect(rows()).toHaveLength(2);
      expect(rows().filter((r) => r.automatic)).toHaveLength(1);
    });

    it("le message libre d'une relance manuelle n'apparaît dans aucune notification", async () => {
      seedPoll();
      previous("club_poll", POLL, ago(13), { message: "MESSAGE-SENTINELLE" });
      await runReminders(db());
      expect(outbox().length).toBeGreaterThan(0);
      expect(JSON.stringify(outbox())).not.toContain("MESSAGE-SENTINELLE");
    });
  });

  describe("entraînements", () => {
    it("le rappel part, laisse une ligne automatique et compte dans le quota", async () => {
      seedTraining();
      await runReminders(db());
      expect(byKey("training-response:")).toHaveLength(1);
      expect(rows()).toHaveLength(1);
      expect(rows()[0]).toMatchObject({ subject_type: "training", subject_id: OCC, automatic: true, team_id: U15 });
      expect([...rows()[0]!.licencie_ids].sort()).toEqual([LINA, HUGO, EMMA].sort());
    });
    it("sauté si une relance manuelle date de moins de 12 h, ou si le quota est atteint", async () => {
      seedTraining();
      previous("training", OCC, ago(3));
      await runReminders(db());
      expect(byKey("training-response:")).toHaveLength(0);
      state.responseReminders = [];
      previous("training", OCC, ago(60));
      previous("training", OCC, ago(40));
      previous("training", OCC, ago(20));
      await runReminders(db());
      expect(byKey("training-response:")).toHaveLength(0);
      expect(rows()).toHaveLength(3);
    });
  });

  describe("convocations", () => {
    it("le rappel part, laisse une ligne automatique (since = sent_at) et compte dans le quota", async () => {
      seedConvocation();
      await runReminders(db());
      expect(byKey("auto-convocation-reminder:")).toHaveLength(1);
      expect(rows()[0]).toMatchObject({ subject_type: "match_convocation", subject_id: CONV, automatic: true, licencie_ids: [HUGO], team_id: U15 });
    });
    it("sauté si une relance manuelle date de moins de 12 h (même si reminded_at n'est pas lu), si le quota est atteint ; une relance d'avant le dernier envoi ne compte plus", async () => {
      seedConvocation();
      previous("match_convocation", CONV, ago(2));
      await runReminders(db());
      expect(byKey("auto-convocation-reminder:")).toHaveLength(0);

      state.responseReminders = [];
      previous("match_convocation", CONV, "2026-12-01T12:00:00Z");
      previous("match_convocation", CONV, "2026-12-01T23:00:00Z");
      previous("match_convocation", CONV, "2026-12-02T12:00:00Z");
      await runReminders(db());
      expect(byKey("auto-convocation-reminder:")).toHaveLength(0);
      expect(rows()).toHaveLength(3);

      // Nouvel envoi après ces relances : le compteur repart de zéro.
      state.convocations[0]!.sent_at = "2026-12-03T09:00:00Z";
      await runReminders(db());
      expect(byKey("auto-convocation-reminder:")).toHaveLength(1);
      expect(rows()).toHaveLength(4);
    });
  });
});
